import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig } from "../../config/types.js";
import {
  aggregateTrace,
  formatTraceSummary,
  readTraceFile,
  type TraceRecord,
  type TraceSummary,
  traceFilePath,
} from "../../core/trace.js";
import { isAdditiveCacheConvention } from "../../llm/usage.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

export interface TraceInspectorPluginOptions {
  /** Directory containing `<sessionId>.jsonl` trace files */
  tracesDir: string;
  /** Maximum number of trace records embedded into the replay timeline (default: 400) */
  maxTimelineRecords?: number;
}

export interface TraceSessionListItem {
  sessionId: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface ContextGrowthPoint {
  step: number;
  seq: number;
  ts: string;
  source: "message_end" | "turn_end";
  label: string;
  promptTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  deltaTokens: number;
  compacted: boolean;
}

export type TraceChartMode = "curve" | "bars";

export interface TraceInspectorSnapshot {
  sessions: TraceSessionListItem[];
  selectedSessionId: string | null;
  summary: TraceSummary | null;
  contextSeries: ContextGrowthPoint[];
  records: TraceRecord[];
  totalRecords: number;
  truncated: boolean;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = ((ms % 60_000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function formatSignedNumber(n: number): string {
  if (n > 0) return `+${formatNumber(n)}`;
  if (n < 0) return `-${formatNumber(Math.abs(n))}`;
  return "0";
}

function hasUsableTokenUsage(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const u = raw as Record<string, unknown>;
  return (
    num(u.inputTokens) > 0 ||
    num(u.outputTokens) > 0 ||
    num(u.cacheReadTokens) > 0 ||
    num(u.totalTokens) > 0
  );
}

/**
 * Extracts per-step context size progression from trace records.
 * Prefers `message_end` (per LLM call) for full multi-step granularity, falling back to
 * `turn_end` when a trace only records turn-level usage.
 */
export function extractContextGrowthSeries(records: TraceRecord[]): ContextGrowthPoint[] {
  const hasMessageUsage = records.some(
    (rec) => rec.kind === "message_end" && hasUsableTokenUsage(rec.data?.usage),
  );
  const targetKind: "message_end" | "turn_end" = hasMessageUsage ? "message_end" : "turn_end";

  const series: ContextGrowthPoint[] = [];
  let prevPromptTokens = 0;
  let pendingCompaction = false;

  for (const rec of records) {
    if (rec.kind === "compaction_end") {
      pendingCompaction = true;
      continue;
    }
    if (rec.kind !== targetKind) continue;

    const rawUsage = rec.data?.usage;
    if (!hasUsableTokenUsage(rawUsage)) continue;
    const u = rawUsage as Record<string, unknown>;
    const inputTokens = num(u.inputTokens);
    const outputTokens = num(u.outputTokens);
    const cacheReadTokens = num(u.cacheReadTokens);
    const cacheWriteTokens = num(u.cacheWriteTokens);
    const totalTokens = num(u.totalTokens);

    const additive = isAdditiveCacheConvention({
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
    });
    const promptTokens = additive
      ? inputTokens + cacheReadTokens + cacheWriteTokens
      : inputTokens > 0
        ? inputTokens
        : Math.max(0, totalTokens - outputTokens);

    const step = series.length + 1;
    const turnIdx = rec.data?.turnIndex;
    const label =
      targetKind === "turn_end" && typeof turnIdx === "number" ? `T${turnIdx}` : `#${step}`;
    const deltaTokens = series.length === 0 ? 0 : promptTokens - prevPromptTokens;

    series.push({
      step,
      seq: rec.seq,
      ts: rec.ts,
      source: targetKind,
      label,
      promptTokens,
      outputTokens,
      cacheReadTokens: Math.min(cacheReadTokens, promptTokens),
      deltaTokens,
      compacted: pendingCompaction,
    });

    prevPromptTokens = promptTokens;
    pendingCompaction = false;
  }

  return series;
}

function renderContextChartSvg(series: ContextGrowthPoint[], mode: TraceChartMode): string {
  const W = 320;
  const H = 124;
  const padL = 36;
  const padR = 8;
  const padT = 10;
  const padB = 20;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxVal = Math.max(1, ...series.map((p) => p.promptTokens));
  const yAt = (val: number) => padT + plotH - (Math.max(0, val) / maxVal) * plotH;

  const yTicks = [0, 0.5, 1].map((ratio) => {
    const val = Math.round(maxVal * ratio);
    const y = yAt(val);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="ctx-grid" />
      <text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="ctx-axis">${escapeHtml(formatNumber(val))}</text>`;
  });

  const xLabelIndexes = new Set<number>([0, series.length - 1]);
  if (series.length >= 5) {
    xLabelIndexes.add(Math.floor((series.length - 1) / 2));
  }

  let bodySvg = "";
  const xLabels: string[] = [];

  if (mode === "bars") {
    const n = series.length;
    const slotW = plotW / Math.max(1, n);
    const barW = Math.max(4, Math.min(28, slotW * 0.68));
    const bars = series.map((pt, i) => {
      const cx = padL + slotW * (i + 0.5);
      const x = cx - barW / 2;
      const totalH = (pt.promptTokens / maxVal) * plotH;
      const cacheH = (pt.cacheReadTokens / maxVal) * plotH;
      const uncachedH = Math.max(0, totalH - cacheH);
      const topY = padT + plotH - totalH;
      const cacheY = padT + plotH - cacheH;
      if (xLabelIndexes.has(i)) {
        xLabels.push(
          `<text x="${cx.toFixed(1)}" y="${H - 4}" text-anchor="middle" class="ctx-axis">${escapeHtml(pt.label)}</text>`,
        );
      }
      const compactMark = pt.compacted
        ? `<line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${padT + plotH}" class="ctx-compact-line" />`
        : "";
      return `${compactMark}
        <g class="ctx-hit" data-ctx-idx="${i}">
          <rect x="${(padL + slotW * i).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent" />
          ${uncachedH > 0 ? `<rect x="${x.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${uncachedH.toFixed(1)}" rx="2" class="ctx-bar-prompt" />` : ""}
          ${cacheH > 0 ? `<rect x="${x.toFixed(1)}" y="${cacheY.toFixed(1)}" width="${barW.toFixed(1)}" height="${cacheH.toFixed(1)}" rx="2" class="ctx-bar-cache" />` : ""}
        </g>`;
    });
    bodySvg = bars.join("");
  } else {
    const n = series.length;
    const xAt = (i: number) => (n === 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);

    const promptCoords = series.map((pt, i) => ({ x: xAt(i), y: yAt(pt.promptTokens) }));
    const hasCache = series.some((pt) => pt.cacheReadTokens > 0);
    const cacheCoords = series.map((pt, i) => ({ x: xAt(i), y: yAt(pt.cacheReadTokens) }));

    const linePoints = promptCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const baseY = (padT + plotH).toFixed(1);
    const areaPoints =
      n === 1
        ? `${(promptCoords[0]!.x - 14).toFixed(1)},${baseY} ${(promptCoords[0]!.x - 14).toFixed(1)},${promptCoords[0]!.y.toFixed(1)} ${(promptCoords[0]!.x + 14).toFixed(1)},${promptCoords[0]!.y.toFixed(1)} ${(promptCoords[0]!.x + 14).toFixed(1)},${baseY}`
        : `${promptCoords[0]!.x.toFixed(1)},${baseY} ${linePoints} ${promptCoords[n - 1]!.x.toFixed(1)},${baseY}`;

    const cacheLine = hasCache
      ? `<polyline points="${cacheCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ")}" class="ctx-line-cache" />`
      : "";

    const slotW = plotW / Math.max(1, n);
    const markers = series.map((pt, i) => {
      const c = promptCoords[i]!;
      if (xLabelIndexes.has(i)) {
        xLabels.push(
          `<text x="${c.x.toFixed(1)}" y="${H - 4}" text-anchor="middle" class="ctx-axis">${escapeHtml(pt.label)}</text>`,
        );
      }
      const compactMark = pt.compacted
        ? `<line x1="${c.x.toFixed(1)}" y1="${padT}" x2="${c.x.toFixed(1)}" y2="${padT + plotH}" class="ctx-compact-line" />`
        : "";
      const hitX = n === 1 ? padL : Math.max(padL, c.x - slotW / 2);
      const hitW = n === 1 ? plotW : slotW;
      return `${compactMark}
        <g class="ctx-hit" data-ctx-idx="${i}">
          <rect x="${hitX.toFixed(1)}" y="${padT}" width="${hitW.toFixed(1)}" height="${plotH}" fill="transparent" />
          <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${n <= 24 ? 2.8 : 2}" class="ctx-dot${pt.compacted ? " compacted" : ""}" />
        </g>`;
    });

    bodySvg = `
      <polygon points="${areaPoints}" class="ctx-area" />
      ${n > 1 ? `<polyline points="${linePoints}" class="ctx-line-prompt" />` : ""}
      ${cacheLine}
      ${markers.join("")}`;
  }

  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="ctx-svg" role="img" aria-label="Context growth chart">
    ${yTicks.join("")}
    ${bodySvg}
    ${xLabels.join("")}
  </svg>`;
}
/**
 * Lists `<sessionId>.jsonl` trace files in `tracesDir`, sorted by most recently modified first.
 */
export function listTraceSessions(tracesDir: string): TraceSessionListItem[] {
  if (!existsSync(tracesDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(tracesDir);
  } catch {
    return [];
  }
  const items: TraceSessionListItem[] = [];
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (!sessionId) continue;
    const fullPath = join(tracesDir, name);
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      items.push({
        sessionId,
        path: fullPath,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // Ignore unreadable or rotated-away files
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.sessionId.localeCompare(b.sessionId));
  return items;
}

/**
 * Loads and aggregates a trace snapshot for the given (or most recent) session.
 */
export function loadTraceSnapshot(
  tracesDir: string,
  preferredSessionId: string | null,
  maxTimelineRecords = 400,
): TraceInspectorSnapshot {
  const sessions = listTraceSessions(tracesDir);
  if (sessions.length === 0) {
    return {
      sessions: [],
      selectedSessionId: null,
      summary: null,
      contextSeries: [],
      records: [],
      totalRecords: 0,
      truncated: false,
    };
  }

  const matched =
    (preferredSessionId ? sessions.find((s) => s.sessionId === preferredSessionId) : undefined) ??
    sessions[0];
  if (!matched) {
    return {
      sessions,
      selectedSessionId: null,
      summary: null,
      contextSeries: [],
      records: [],
      totalRecords: 0,
      truncated: false,
    };
  }

  const allRecords = readTraceFile(matched.path);
  const summary = aggregateTrace(allRecords, matched.path);
  const contextSeries = extractContextGrowthSeries(allRecords);
  const truncated = allRecords.length > maxTimelineRecords;
  const records = truncated ? allRecords.slice(-maxTimelineRecords) : allRecords;

  return {
    sessions,
    selectedSessionId: matched.sessionId,
    summary,
    contextSeries,
    records,
    totalRecords: allRecords.length,
    truncated,
  };
}

function classifyEventCategory(kind: string): "turn" | "tool" | "error" | "control" | "other" {
  if (kind === "error" || kind === "tool_error") return "error";
  if (kind.startsWith("tool_") || kind === "tool_call") return "tool";
  if (
    kind === "turn_start" ||
    kind === "turn_end" ||
    kind === "agent_start" ||
    kind === "agent_end" ||
    kind === "message_start" ||
    kind === "message_end"
  ) {
    return "turn";
  }
  if (
    kind.startsWith("subagent_") ||
    kind.startsWith("compaction_") ||
    kind === "steering_injected" ||
    kind === "progress_checkpoint" ||
    kind === "todo_updated"
  ) {
    return "control";
  }
  return "other";
}

function summarizeRecordHeadline(rec: TraceRecord): string {
  const data = rec.data ?? {};
  switch (rec.kind) {
    case "turn_start":
      return `Turn #${String(data.turnIndex ?? "?")} started`;
    case "turn_end": {
      const stop = String(data.stopReason ?? "stop");
      const usage = data.usage as { totalTokens?: number } | undefined;
      return `Turn #${String(data.turnIndex ?? "?")} → ${stop}${usage?.totalTokens ? ` (${formatNumber(usage.totalTokens)} tok)` : ""}`;
    }
    case "tool_start":
      return `Call ${String(data.toolName ?? "tool")}`;
    case "tool_end": {
      const name = String(data.toolName ?? "tool");
      const dur =
        typeof data.durationMs === "number" ? ` · ${formatDuration(data.durationMs)}` : "";
      const err = data.isError ? " [ERR]" : "";
      return `${name}${dur}${err}`;
    }
    case "message_end":
      return `Assistant message (${String(data.stopReason ?? "done")})`;
    case "subagent_start":
      return `Subagent ${String(data.role ?? "worker")} started`;
    case "subagent_end":
      return `Subagent ${String(data.role ?? "worker")} → ${String(data.stopReason ?? "done")}`;
    case "compaction_start":
      return `Compaction started (${String(data.reason ?? "auto")})`;
    case "compaction_end":
      return `Compacted ${String(data.compactedEntryCount ?? 0)} entries`;
    case "progress_checkpoint":
      return `Checkpoint: ${String(data.reason ?? "limit")}`;
    case "steering_injected":
      return `Steering injected (skipped ${String(data.skippedToolCalls ?? 0)} tools)`;
    case "error":
      return String(data.error ?? "Error").slice(0, 80);
    default:
      return rec.kind;
  }
}

function renderTracePanelHtml(
  snapshot: TraceInspectorSnapshot,
  activeTab: "analysis" | "replay",
  chartMode: TraceChartMode,
  statusMessage: string | null,
): string {
  const { sessions, selectedSessionId, summary, contextSeries, records, totalRecords, truncated } =
    snapshot;

  const sessionOptions = sessions
    .map((s) => {
      const selected = s.sessionId === selectedSessionId ? " selected" : "";
      const label = `${s.sessionId.slice(0, 14)} (${formatBytes(s.sizeBytes)})`;
      return `<option value="${escapeHtml(s.sessionId)}"${selected}>${escapeHtml(label)}</option>`;
    })
    .join("");

  let analysisHtml = `<div class="empty">No trace files recorded yet. Run a turn with tracing enabled to inspect execution metrics.</div>`;

  if (summary) {
    const errorRatePct = (summary.toolErrorRate * 100).toFixed(1);
    const cacheHitPct = (summary.cacheHitRatio * 100).toFixed(1);
    const toolRows = Object.entries(summary.tools).sort(
      (a, b) => b[1].totalMs - a[1].totalMs || b[1].calls - a[1].calls,
    );
    const maxToolMs = Math.max(1, ...toolRows.map(([, st]) => st.totalMs));

    const toolListHtml =
      toolRows.length === 0
        ? `<div class="empty">No tool calls recorded in this trace.</div>`
        : toolRows
            .map(([name, st]) => {
              const pct = Math.max(4, Math.round((st.totalMs / maxToolMs) * 100));
              const errBadge =
                st.errors > 0 ? `<span class="badge err">${st.errors} err</span>` : "";
              return `<div class="tool-row">
                <div class="tool-head">
                  <span class="tool-name mono">${escapeHtml(name)}</span>
                  <span class="tool-stats mono">${st.calls}× · avg ${formatDuration(st.avgMs)} · ${formatDuration(st.totalMs)} ${errBadge}</span>
                </div>
                <div class="bar-track"><div class="bar-fill${st.errors > 0 ? " warn" : ""}" style="width:${pct}%"></div></div>
              </div>`;
            })
            .join("");

    const stopReasonChips = Object.entries(summary.stopReasons)
      .map(
        ([reason, count]) =>
          `<span class="chip mono">${escapeHtml(reason)}: <b>${count}</b></span>`,
      )
      .join("");

    const healthChips = [
      summary.errors > 0
        ? `<span class="chip err mono">errors: <b>${summary.errors}</b></span>`
        : `<span class="chip ok mono">errors: <b>0</b></span>`,
      `<span class="chip mono">compactions: <b>${summary.compactions}</b></span>`,
      `<span class="chip mono">subagents: <b>${summary.subAgents}</b></span>`,
      `<span class="chip mono">checkpoints: <b>${summary.progressCheckpoints}</b></span>`,
      `<span class="chip mono">steering: <b>${summary.steeringInjections}</b></span>`,
    ].join("");

    const peakPrompt = contextSeries.reduce((m, p) => Math.max(m, p.promptTokens), 0);
    const lastPoint = contextSeries[contextSeries.length - 1];
    const positiveDeltas = contextSeries.slice(1).map((p) => p.deltaTokens);
    const avgDelta =
      positiveDeltas.length > 0
        ? Math.round(positiveDeltas.reduce((a, b) => a + b, 0) / positiveDeltas.length)
        : 0;
    const compactCount = contextSeries.filter((p) => p.compacted).length;

    const contextGrowthHtml =
      contextSeries.length === 0
        ? `<div class="empty">No token usage recorded yet.</div>`
        : `
          <div class="ctx-meta mono muted">
            <span>peak <b>${formatNumber(peakPrompt)}</b></span>
            <span>last <b>${formatNumber(lastPoint?.promptTokens ?? 0)}</b></span>
            ${positiveDeltas.length > 0 ? `<span>avg Δ <b>${formatSignedNumber(avgDelta)}</b>/step</span>` : ""}
            ${compactCount > 0 ? `<span class="ctx-compact-tag">${compactCount} compact</span>` : ""}
          </div>
          <div id="ctx-chart-wrap" class="ctx-chart-wrap">
            ${renderContextChartSvg(contextSeries, chartMode)}
          </div>
          <div id="ctx-chart-readout" class="ctx-readout mono">
            ${
              lastPoint
                ? `${escapeHtml(lastPoint.label)} · prompt ${formatNumber(lastPoint.promptTokens)} (${formatSignedNumber(lastPoint.deltaTokens)}) · cache ${formatNumber(lastPoint.cacheReadTokens)} · out ${formatNumber(lastPoint.outputTokens)}`
                : ""
            }
          </div>
          <div class="ctx-legend">
            <span class="ctx-legend-item"><i class="ctx-swatch prompt"></i>prompt</span>
            <span class="ctx-legend-item"><i class="ctx-swatch cache"></i>cache read</span>
            ${compactCount > 0 ? `<span class="ctx-legend-item"><i class="ctx-swatch compact"></i>compaction</span>` : ""}
          </div>
        `;

    analysisHtml = `
      <div class="kpi-grid">
        <div class="kpi">
          <div class="kpi-label">Turns</div>
          <div class="kpi-val">${summary.turns}</div>
          <div class="kpi-sub">${summary.records} events</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Duration</div>
          <div class="kpi-val">${formatDuration(summary.durationMs)}</div>
          <div class="kpi-sub">${summary.assistantMessages} msgs</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Tool Calls</div>
          <div class="kpi-val">${summary.toolCalls}</div>
          <div class="kpi-sub${summary.toolErrors > 0 ? " err-text" : ""}">${summary.toolErrors} err (${errorRatePct}%)</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Tokens</div>
          <div class="kpi-val">${formatNumber(summary.usage.totalTokens)}</div>
          <div class="kpi-sub">in ${formatNumber(summary.usage.inputTokens)} · out ${formatNumber(summary.usage.outputTokens)}</div>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <span>Context Growth</span>
          <div class="ctx-mode-switch">
            <button type="button" class="ctx-mode-btn${chartMode === "curve" ? " active" : ""}" data-chart-mode="curve">Curve</button>
            <button type="button" class="ctx-mode-btn${chartMode === "bars" ? " active" : ""}" data-chart-mode="bars">Bars</button>
          </div>
        </div>
        ${contextGrowthHtml}
      </div>

      <div class="section">
        <div class="section-head">
          <span>Cache & Stream</span>
          <span class="mono muted">cache hit ${cacheHitPct}%</span>
        </div>
        <div class="chip-row">
          <span class="chip mono">cache_read: <b>${formatNumber(summary.usage.cacheReadTokens ?? 0)}</b></span>
          <span class="chip mono">cache_write: <b>${formatNumber(summary.usage.cacheWriteTokens ?? 0)}</b></span>
          <span class="chip mono">thinking: <b>${formatNumber(summary.streamed.thinkingChars)} ch</b></span>
          <span class="chip mono">output: <b>${formatNumber(summary.streamed.messageChars)} ch</b></span>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <span>Tool Latency & Errors</span>
          <span class="mono muted">${toolRows.length} tools</span>
        </div>
        <div class="tool-list">${toolListHtml}</div>
      </div>

      <div class="section">
        <div class="section-head"><span>Execution Health</span></div>
        <div class="chip-row">${healthChips}</div>
        ${stopReasonChips ? `<div class="chip-row" style="margin-top:6px">${stopReasonChips}</div>` : ""}
      </div>
    `;
  }

  const firstRec = records[0];
  const firstTs = firstRec ? Date.parse(firstRec.ts) : 0;
  const replayData = records.map((rec, idx) => {
    const parsedTs = Date.parse(rec.ts);
    const offsetMs =
      Number.isFinite(parsedTs) && Number.isFinite(firstTs) ? Math.max(0, parsedTs - firstTs) : 0;
    return {
      idx,
      seq: rec.seq,
      ts: rec.ts,
      offsetMs,
      kind: rec.kind,
      category: classifyEventCategory(rec.kind),
      headline: summarizeRecordHeadline(rec),
      data: rec.data ?? null,
    };
  });

  const summaryText = summary ? formatTraceSummary(summary) : "";

  return `<style>
  body { padding: 8px 10px; }
  .mono { font-family: var(--font-mono, ui-monospace, monospace); }
  .muted { color: var(--text-muted); }
  .err-text { color: var(--danger); }
  .toolbar { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
  .toolbar-row { display: flex; align-items: center; gap: 6px; }
  .select { flex: 1; min-width: 0; height: 26px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg-surface); color: var(--text-primary); font-size: 12px; }
  .btn { height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg-surface); color: var(--text-primary); font-size: 12px; cursor: pointer; white-space: nowrap; }
  .btn:hover:not(:disabled) { background: var(--bg-hover); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  .tabs { display: flex; gap: 6px; margin-bottom: 8px; }
  .tab { flex: 1; height: 28px; border-radius: 7px; border: 1px solid var(--border-hairline); background: var(--bg-surface); color: var(--text-secondary); font-size: 12px; font-weight: 500; cursor: pointer; }
  .tab.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
  .notice { margin-bottom: 8px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg-surface); color: var(--text-secondary); font-size: 12px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-bottom: 8px; }
  .kpi { padding: 8px 9px; border-radius: 8px; border: 1px solid var(--border-hairline); background: var(--bg-surface); }
  .kpi-label { font-size: 11px; color: var(--text-muted); margin-bottom: 2px; }
  .kpi-val { font-size: 16px; font-weight: 600; color: var(--text-primary); line-height: 1.25; }
  .kpi-sub { font-size: 11px; color: var(--text-secondary); margin-top: 2px; }
  .section { margin-bottom: 8px; padding: 8px 9px; border-radius: 8px; border: 1px solid var(--border-hairline); background: var(--bg-surface); }
  .section-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; font-weight: 600; color: var(--text-primary); margin-bottom: 6px; }
  .tool-list { display: flex; flex-direction: column; gap: 7px; }
  .tool-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; margin-bottom: 3px; }
  .tool-name { font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tool-stats { color: var(--text-secondary); white-space: nowrap; }
  .bar-track { height: 5px; border-radius: 999px; background: var(--bg-subtle); overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--accent); }
  .bar-fill.warn { background: var(--danger); }
  .badge { padding: 0 5px; border-radius: 999px; font-size: 10px; }
  .badge.err { background: var(--danger-soft); color: var(--danger); }
  .chip-row { display: flex; flex-wrap: wrap; gap: 5px; }
  .chip { padding: 2px 6px; border-radius: 6px; background: var(--bg-subtle); color: var(--text-secondary); font-size: 11px; }
  .chip.err { background: var(--danger-soft); color: var(--danger); }
  .chip.ok { background: var(--success-soft); color: var(--success); }
  .replay-controls { display: flex; flex-direction: column; gap: 6px; padding: 8px 9px; border-radius: 8px; border: 1px solid var(--border-hairline); background: var(--bg-surface); margin-bottom: 8px; }
  .play-row { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .scrubber { width: 100%; accent-color: var(--accent); }
  .filter-row { display: flex; gap: 4px; flex-wrap: wrap; }
  .filter-btn { height: 22px; padding: 0 7px; border-radius: 999px; border: 1px solid var(--border-hairline); background: var(--bg-canvas); color: var(--text-secondary); font-size: 11px; cursor: pointer; }
  .filter-btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
  .timeline { display: flex; flex-direction: column; gap: 4px; max-height: 240px; overflow-y: auto; margin-bottom: 8px; }
  .ev-item { display: flex; align-items: center; gap: 6px; padding: 5px 7px; border-radius: 6px; border: 1px solid var(--border-hairline); background: var(--bg-surface); cursor: pointer; font-size: 12px; text-align: left; width: 100%; color: var(--text-primary); }
  .ev-item:hover { background: var(--bg-hover); }
  .ev-item.active { border-color: var(--accent); background: var(--accent-soft); }
  .ev-item.cat-error { border-color: var(--danger); }
  .ev-seq { font-size: 10px; color: var(--text-muted); min-width: 28px; }
  .ev-time { font-size: 10px; color: var(--text-muted); min-width: 48px; }
  .ev-head { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .detail-box { padding: 8px 9px; border-radius: 8px; border: 1px solid var(--border-strong); background: var(--bg-surface); }
  .detail-pre { margin: 6px 0 0; padding: 6px 8px; border-radius: 6px; background: var(--bg-canvas); color: var(--text-primary); font-size: 11px; line-height: 1.45; max-height: 200px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
  .empty { font-size: 12px; color: var(--text-muted); padding: 8px 4px; }
  .ctx-mode-switch { display: inline-flex; gap: 3px; }
  .ctx-mode-btn { height: 20px; padding: 0 7px; border-radius: 5px; border: 1px solid var(--border-hairline); background: var(--bg-canvas); color: var(--text-secondary); font-size: 10.5px; cursor: pointer; }
  .ctx-mode-btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .ctx-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 10.5px; margin-bottom: 5px; }
  .ctx-meta b { color: var(--text-primary); font-weight: 600; }
  .ctx-compact-tag { color: var(--warning, #d97706); font-weight: 600; }
  .ctx-chart-wrap { width: 100%; overflow: hidden; border-radius: 6px; background: var(--bg-canvas); border: 1px solid var(--border-hairline); padding: 4px 2px 2px; box-sizing: border-box; }
  .ctx-svg { display: block; width: 100%; height: 124px; }
  .ctx-grid { stroke: var(--border-hairline); stroke-width: 1; stroke-dasharray: 2 2; }
  .ctx-axis { fill: var(--text-muted); font-size: 10px; font-family: var(--font-mono, ui-monospace, monospace); }
  .ctx-area { fill: var(--accent); fill-opacity: 0.14; }
  .ctx-line-prompt { fill: none; stroke: var(--accent); stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
  .ctx-line-cache { fill: none; stroke: var(--success, #16a34a); stroke-width: 1.3; stroke-dasharray: 3 2; stroke-linejoin: round; }
  .ctx-dot { fill: var(--accent); stroke: var(--bg-canvas); stroke-width: 1.2; cursor: pointer; }
  .ctx-dot.compacted { fill: var(--warning, #d97706); }
  .ctx-bar-prompt { fill: var(--accent); fill-opacity: 0.85; cursor: pointer; }
  .ctx-bar-cache { fill: var(--success, #16a34a); fill-opacity: 0.72; cursor: pointer; }
  .ctx-hit:hover .ctx-bar-prompt, .ctx-hit:hover .ctx-bar-cache { fill-opacity: 1; }
  .ctx-hit:hover .ctx-dot { r: 4; }
  .ctx-compact-line { stroke: var(--warning, #d97706); stroke-width: 1; stroke-dasharray: 2 2; }
  .ctx-readout { margin-top: 5px; padding: 4px 6px; border-radius: 5px; background: var(--bg-subtle); color: var(--text-secondary); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ctx-legend { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 5px; font-size: 10.5px; color: var(--text-muted); }
  .ctx-legend-item { display: inline-flex; align-items: center; gap: 4px; }
  .ctx-swatch { display: inline-block; width: 8px; height: 8px; border-radius: 2px; }
  .ctx-swatch.prompt { background: var(--accent); }
  .ctx-swatch.cache { background: var(--success, #16a34a); }
  .ctx-swatch.compact { background: var(--warning, #d97706); }
</style>

<div class="toolbar">
  <div class="toolbar-row">
    <select id="session-select" class="select" ${sessions.length === 0 ? "disabled" : ""}>
      ${sessionOptions || "<option>No trace sessions</option>"}
    </select>
    <button id="btn-refresh" class="btn" title="Refresh traces">Refresh</button>
    <button id="btn-copy" class="btn" ${!summary ? "disabled" : ""} title="Copy formatted summary">Copy</button>
  </div>
</div>

${statusMessage ? `<div class="notice">${escapeHtml(statusMessage)}</div>` : ""}

<div class="tabs">
  <button id="tab-analysis" class="tab${activeTab === "analysis" ? " active" : ""}">Analysis</button>
  <button id="tab-replay" class="tab${activeTab === "replay" ? " active" : ""}">Replay (${records.length}${truncated ? `/${totalRecords}` : ""})</button>
</div>

<div id="view-analysis" style="${activeTab === "analysis" ? "" : "display:none"}">
  ${analysisHtml}
</div>

<div id="view-replay" style="${activeTab === "replay" ? "" : "display:none"}">
  ${
    records.length === 0
      ? `<div class="empty">No trace events available for replay.</div>`
      : `
    <div class="replay-controls">
      <div class="play-row">
        <button id="btn-first" class="btn" title="First">⏮</button>
        <button id="btn-prev" class="btn" title="Previous">◀</button>
        <button id="btn-play" class="btn">▶ Play</button>
        <button id="btn-next" class="btn" title="Next">▶</button>
        <button id="btn-last" class="btn" title="Last">⏭</button>
        <button id="btn-speed" class="btn mono" title="Playback speed">1×</button>
        <span id="step-label" class="mono muted" style="margin-left:auto;font-size:11px"></span>
      </div>
      <input id="scrubber" class="scrubber" type="range" min="0" max="${Math.max(0, records.length - 1)}" value="0" />
      <div class="filter-row">
        <button class="filter-btn active" data-cat="all">All</button>
        <button class="filter-btn" data-cat="turn">Turns</button>
        <button class="filter-btn" data-cat="tool">Tools</button>
        <button class="filter-btn" data-cat="error">Errors</button>
        <button class="filter-btn" data-cat="control">Control</button>
      </div>
    </div>
    <div id="timeline" class="timeline"></div>
    <div id="detail-box" class="detail-box">
      <div class="section-head" style="margin-bottom:0">
        <span id="detail-title" class="mono">Select an event</span>
        <span id="detail-meta" class="mono muted" style="font-size:11px"></span>
      </div>
      <pre id="detail-pre" class="detail-pre mono"></pre>
    </div>
  `
  }
</div>

<script>
  const EVENTS = ${safeJsonForScript(replayData)};
  const CONTEXT_SERIES = ${safeJsonForScript(contextSeries)};
  const SUMMARY_TEXT = ${safeJsonForScript(summaryText)};

  let currentTab = ${safeJsonForScript(activeTab)};
  let chartMode = ${safeJsonForScript(chartMode)};
  let filterCat = "all";
  let cursor = 0;
  let playing = false;
  let speedIdx = 0;
  const SPEEDS = [1, 2, 4];
  let playTimer = null;

  function filteredEvents() {
    if (filterCat === "all") return EVENTS;
    return EVENTS.filter((e) => e.category === filterCat);
  }

  function fmtOffset(ms) {
    if (ms < 1000) return "+" + ms + "ms";
    return "+" + (ms / 1000).toFixed(2) + "s";
  }

  function stopPlay() {
    playing = false;
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    const btn = document.getElementById("btn-play");
    if (btn) btn.textContent = "▶ Play";
  }

  function renderReplay() {
    const list = filteredEvents();
    const timeline = document.getElementById("timeline");
    const scrubber = document.getElementById("scrubber");
    const stepLabel = document.getElementById("step-label");
    const detailTitle = document.getElementById("detail-title");
    const detailMeta = document.getElementById("detail-meta");
    const detailPre = document.getElementById("detail-pre");
    if (!timeline || !scrubber) return;

    if (list.length === 0) {
      timeline.innerHTML = '<div class="empty">No events match this filter.</div>';
      scrubber.max = "0";
      scrubber.value = "0";
      if (stepLabel) stepLabel.textContent = "0 / 0";
      if (detailTitle) detailTitle.textContent = "No event";
      if (detailMeta) detailMeta.textContent = "";
      if (detailPre) detailPre.textContent = "";
      return;
    }

    if (cursor >= list.length) cursor = list.length - 1;
    if (cursor < 0) cursor = 0;
    scrubber.max = String(list.length - 1);
    scrubber.value = String(cursor);

    const active = list[cursor];
    if (stepLabel) {
      stepLabel.textContent = (cursor + 1) + " / " + list.length + " · " + fmtOffset(active.offsetMs);
    }

    timeline.innerHTML = list
      .map((ev, i) => {
        const cls = "ev-item cat-" + ev.category + (i === cursor ? " active" : "");
        return '<button class="' + cls + '" data-i="' + i + '">'
          + '<span class="ev-seq mono">#' + ev.seq + '</span>'
          + '<span class="ev-time mono">' + fmtOffset(ev.offsetMs) + '</span>'
          + '<span class="ev-head">' + ev.headline.replace(/&/g, "&amp;").replace(/</g, "&lt;") + '</span>'
          + '</button>';
      })
      .join("");

    const activeBtn = timeline.querySelector('.ev-item[data-i="' + cursor + '"]');
    if (activeBtn) activeBtn.scrollIntoView({ block: "nearest" });

    if (detailTitle) detailTitle.textContent = "#" + active.seq + " · " + active.kind;
    if (detailMeta) detailMeta.textContent = active.ts;
    if (detailPre) {
      detailPre.textContent = active.data ? JSON.stringify(active.data, null, 2) : "(no payload)";
    }
  }

  document.getElementById("tab-analysis")?.addEventListener("click", () => {
    stopPlay();
    currentTab = "analysis";
    document.getElementById("view-analysis").style.display = "";
    document.getElementById("view-replay").style.display = "none";
    document.getElementById("tab-analysis").classList.add("active");
    document.getElementById("tab-replay").classList.remove("active");
    window.acodePanel?.invoke("set_tab", { tab: "analysis" }).catch(() => {});
  });

  document.getElementById("tab-replay")?.addEventListener("click", () => {
    currentTab = "replay";
    document.getElementById("view-analysis").style.display = "none";
    document.getElementById("view-replay").style.display = "";
    document.getElementById("tab-analysis").classList.remove("active");
    document.getElementById("tab-replay").classList.add("active");
    renderReplay();
    window.acodePanel?.invoke("set_tab", { tab: "replay" }).catch(() => {});
  });

  document.getElementById("session-select")?.addEventListener("change", async (e) => {
    stopPlay();
    const sessionId = e.target.value;
    await window.acodePanel?.invoke("select_session", { sessionId });
  });

  document.getElementById("btn-refresh")?.addEventListener("click", async () => {
    stopPlay();
    await window.acodePanel?.invoke("refresh");
  });

  document.getElementById("btn-copy")?.addEventListener("click", async () => {
    if (!SUMMARY_TEXT) return;
    try {
      await navigator.clipboard.writeText(SUMMARY_TEXT);
      const btn = document.getElementById("btn-copy");
      if (btn) {
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = "Copy"; }, 1200);
      }
    } catch {}
  });

  document.getElementById("timeline")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".ev-item");
    if (!btn) return;
    stopPlay();
    cursor = Number(btn.getAttribute("data-i") || "0");
    renderReplay();
  });

  document.getElementById("scrubber")?.addEventListener("input", (e) => {
    stopPlay();
    cursor = Number(e.target.value || "0");
    renderReplay();
  });

  document.getElementById("btn-first")?.addEventListener("click", () => { stopPlay(); cursor = 0; renderReplay(); });
  document.getElementById("btn-prev")?.addEventListener("click", () => { stopPlay(); cursor = Math.max(0, cursor - 1); renderReplay(); });
  document.getElementById("btn-next")?.addEventListener("click", () => { stopPlay(); cursor = Math.min(filteredEvents().length - 1, cursor + 1); renderReplay(); });
  document.getElementById("btn-last")?.addEventListener("click", () => { stopPlay(); cursor = Math.max(0, filteredEvents().length - 1); renderReplay(); });

  document.getElementById("btn-speed")?.addEventListener("click", (e) => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    e.target.textContent = SPEEDS[speedIdx] + "×";
    if (playing) {
      stopPlay();
      document.getElementById("btn-play")?.click();
    }
  });

  document.getElementById("btn-play")?.addEventListener("click", (e) => {
    if (playing) {
      stopPlay();
      return;
    }
    const list = filteredEvents();
    if (list.length === 0) return;
    if (cursor >= list.length - 1) cursor = 0;
    playing = true;
    e.target.textContent = "⏸ Pause";
    const intervalMs = Math.round(600 / SPEEDS[speedIdx]);
    playTimer = setInterval(() => {
      const curList = filteredEvents();
      if (cursor >= curList.length - 1) {
        stopPlay();
        return;
      }
      cursor += 1;
      renderReplay();
    }, intervalMs);
  });

  document.querySelectorAll(".filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      stopPlay();
      filterCat = btn.getAttribute("data-cat") || "all";
      cursor = 0;
      document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderReplay();
    });
  });

  function fmtNum(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(2) + "M";
    if (n >= 10000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }

  function fmtSigned(n) {
    if (n > 0) return "+" + fmtNum(n);
    if (n < 0) return "-" + fmtNum(Math.abs(n));
    return "0";
  }

  function escHtml(raw) {
    return String(raw).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function updateContextReadout(idx) {
    const el = document.getElementById("ctx-chart-readout");
    const pt = CONTEXT_SERIES[idx];
    if (!el || !pt) return;
    const compactText = pt.compacted ? " · compacted" : "";
    el.textContent =
      pt.label + " · prompt " + fmtNum(pt.promptTokens) +
      " (" + fmtSigned(pt.deltaTokens) + ") · cache " + fmtNum(pt.cacheReadTokens) +
      " · out " + fmtNum(pt.outputTokens) + compactText;
  }

  let lastChartWidth = 0;

  function renderContextChart(force) {
    const wrap = document.getElementById("ctx-chart-wrap");
    if (!wrap || !CONTEXT_SERIES.length) return;
    const measured = wrap.clientWidth > 0 ? Math.max(200, Math.floor(wrap.clientWidth - 4)) : 320;
    if (!force && measured === lastChartWidth) return;
    lastChartWidth = measured;
    const W = measured, H = 124, padL = 40, padR = 10, padT = 10, padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxVal = Math.max(1, ...CONTEXT_SERIES.map((p) => p.promptTokens));
    const yAt = (v) => padT + plotH - (Math.max(0, v) / maxVal) * plotH;

    const yTicks = [0, 0.5, 1].map((r) => {
      const val = Math.round(maxVal * r);
      const y = yAt(val);
      return '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" class="ctx-grid" />' +
        '<text x="' + (padL - 5) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" class="ctx-axis">' + escHtml(fmtNum(val)) + '</text>';
    });

    const n = CONTEXT_SERIES.length;
    const xLabelIndexes = new Set([0, n - 1]);
    const maxTicks = Math.max(2, Math.min(n, Math.floor(plotW / 72) + 1));
    if (n > 2 && maxTicks > 2) {
      for (let t = 1; t < maxTicks - 1; t++) {
        xLabelIndexes.add(Math.round((t * (n - 1)) / (maxTicks - 1)));
      }
    }

    let bodySvg = "";
    const xLabels = [];

    if (chartMode === "bars") {
      const slotW = plotW / Math.max(1, n);
      const barW = Math.max(4, Math.min(28, slotW * 0.68));
      bodySvg = CONTEXT_SERIES.map((pt, i) => {
        const cx = padL + slotW * (i + 0.5);
        const x = cx - barW / 2;
        const totalH = (pt.promptTokens / maxVal) * plotH;
        const cacheH = (pt.cacheReadTokens / maxVal) * plotH;
        const uncachedH = Math.max(0, totalH - cacheH);
        const topY = padT + plotH - totalH;
        const cacheY = padT + plotH - cacheH;
        if (xLabelIndexes.has(i)) {
          xLabels.push('<text x="' + cx.toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle" class="ctx-axis">' + escHtml(pt.label) + '</text>');
        }
        const compactMark = pt.compacted
          ? '<line x1="' + cx.toFixed(1) + '" y1="' + padT + '" x2="' + cx.toFixed(1) + '" y2="' + (padT + plotH) + '" class="ctx-compact-line" />'
          : "";
        return compactMark +
          '<g class="ctx-hit" data-ctx-idx="' + i + '">' +
          '<rect x="' + (padL + slotW * i).toFixed(1) + '" y="' + padT + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '" fill="transparent" />' +
          (uncachedH > 0 ? '<rect x="' + x.toFixed(1) + '" y="' + topY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + uncachedH.toFixed(1) + '" rx="2" class="ctx-bar-prompt" />' : "") +
          (cacheH > 0 ? '<rect x="' + x.toFixed(1) + '" y="' + cacheY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + cacheH.toFixed(1) + '" rx="2" class="ctx-bar-cache" />' : "") +
          '</g>';
      }).join("");
    } else {
      const xAt = (i) => (n === 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
      const promptCoords = CONTEXT_SERIES.map((pt, i) => ({ x: xAt(i), y: yAt(pt.promptTokens) }));
      const hasCache = CONTEXT_SERIES.some((pt) => pt.cacheReadTokens > 0);
      const cacheCoords = CONTEXT_SERIES.map((pt, i) => ({ x: xAt(i), y: yAt(pt.cacheReadTokens) }));
      const linePoints = promptCoords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" ");
      const baseY = (padT + plotH).toFixed(1);
      const areaPoints = n === 1
        ? (promptCoords[0].x - 14).toFixed(1) + "," + baseY + " " + (promptCoords[0].x - 14).toFixed(1) + "," + promptCoords[0].y.toFixed(1) + " " + (promptCoords[0].x + 14).toFixed(1) + "," + promptCoords[0].y.toFixed(1) + " " + (promptCoords[0].x + 14).toFixed(1) + "," + baseY
        : promptCoords[0].x.toFixed(1) + "," + baseY + " " + linePoints + " " + promptCoords[n - 1].x.toFixed(1) + "," + baseY;
      const cacheLine = hasCache
        ? '<polyline points="' + cacheCoords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" ") + '" class="ctx-line-cache" />'
        : "";
      const slotW = plotW / Math.max(1, n);
      const markers = CONTEXT_SERIES.map((pt, i) => {
        const c = promptCoords[i];
        if (xLabelIndexes.has(i)) {
          xLabels.push('<text x="' + c.x.toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle" class="ctx-axis">' + escHtml(pt.label) + '</text>');
        }
        const compactMark = pt.compacted
          ? '<line x1="' + c.x.toFixed(1) + '" y1="' + padT + '" x2="' + c.x.toFixed(1) + '" y2="' + (padT + plotH) + '" class="ctx-compact-line" />'
          : "";
        const hitX = n === 1 ? padL : Math.max(padL, c.x - slotW / 2);
        const hitW = n === 1 ? plotW : slotW;
        return compactMark +
          '<g class="ctx-hit" data-ctx-idx="' + i + '">' +
          '<rect x="' + hitX.toFixed(1) + '" y="' + padT + '" width="' + hitW.toFixed(1) + '" height="' + plotH + '" fill="transparent" />' +
          '<circle cx="' + c.x.toFixed(1) + '" cy="' + c.y.toFixed(1) + '" r="' + (n <= 24 ? 2.8 : 2) + '" class="ctx-dot' + (pt.compacted ? " compacted" : "") + '" />' +
          '</g>';
      }).join("");
      bodySvg = '<polygon points="' + areaPoints + '" class="ctx-area" />' +
        (n > 1 ? '<polyline points="' + linePoints + '" class="ctx-line-prompt" />' : "") +
        cacheLine + markers;
    }

    wrap.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" class="ctx-svg" role="img" aria-label="Context growth chart">' +
      yTicks.join("") + bodySvg + xLabels.join("") + '</svg>';
  }

  document.querySelectorAll(".ctx-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("data-chart-mode") === "bars" ? "bars" : "curve";
      chartMode = next;
      document.querySelectorAll(".ctx-mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderContextChart(true);
      window.acodePanel?.invoke("set_chart_mode", { mode: next }).catch(() => {});
    });
  });

  document.getElementById("ctx-chart-wrap")?.addEventListener("mouseover", (e) => {
    const hit = e.target.closest?.(".ctx-hit");
    if (!hit) return;
    const idx = Number(hit.getAttribute("data-ctx-idx") || "-1");
    if (idx >= 0) updateContextReadout(idx);
  });

  document.getElementById("ctx-chart-wrap")?.addEventListener("click", (e) => {
    const hit = e.target.closest?.(".ctx-hit");
    if (!hit) return;
    const idx = Number(hit.getAttribute("data-ctx-idx") || "-1");
    if (idx >= 0) updateContextReadout(idx);
  });

  if (CONTEXT_SERIES.length) {
    renderContextChart(true);
    const chartWrap = document.getElementById("ctx-chart-wrap");
    if (chartWrap) {
      let resizeRaf = 0;
      const scheduleChartResize = () => {
        if (resizeRaf) cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          renderContextChart(false);
        });
      };
      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(scheduleChartResize);
        ro.observe(chartWrap);
      } else {
        window.addEventListener("resize", scheduleChartResize);
      }
    }
  }

  if (currentTab === "replay") {
    renderReplay();
  }
</script>`;
}

/**
 * Optional right-sidebar plugin for interactive Agent Trace analysis and step-by-step replay.
 * Enable via `plugins: ["trace-inspector"]` in config.json or `--plugin trace-inspector`.
 */
export function createTraceInspectorPlugin(options: TraceInspectorPluginOptions): AgentPlugin {
  const maxTimelineRecords = options.maxTimelineRecords ?? 400;
  let apiRef: PluginAPI | null = null;
  let activeSessionId: string | null = null;
  let pinnedSessionId: string | null = null;
  let activeTab: "analysis" | "replay" = "analysis";
  let chartMode: TraceChartMode = "curve";
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  const renderPanel = (statusMessage: string | null = null): TraceInspectorSnapshot => {
    const preferredSessionId = pinnedSessionId ?? activeSessionId;
    const snapshot = loadTraceSnapshot(options.tracesDir, preferredSessionId, maxTimelineRecords);
    if (pinnedSessionId && snapshot.selectedSessionId !== pinnedSessionId) {
      pinnedSessionId = null;
    }

    if (!apiRef) return snapshot;

    const badge = snapshot.summary
      ? snapshot.summary.errors > 0 || snapshot.summary.toolErrors > 0
        ? "!"
        : String(snapshot.summary.turns)
      : undefined;

    apiRef.registerPanel({
      id: "trace-inspector",
      title: "Trace Replay",
      titleI18n: { zh: "Trace 回放分析" },
      icon: "activity",
      placement: "inspector",
      badge,
      html: renderTracePanelHtml(snapshot, activeTab, chartMode, statusMessage),
      onAction: async ({ action, payload }) => {
        if (action === "refresh") {
          return renderPanel(null);
        }
        if (action === "select_session") {
          const sid = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
          if (!sid) throw new Error("Missing sessionId");
          const expected = traceFilePath(options.tracesDir, sid);
          if (!existsSync(expected)) {
            throw new Error(`Trace file not found for session: ${sid}`);
          }
          pinnedSessionId = sid;
          return renderPanel(null);
        }
        if (action === "set_tab") {
          const tab = payload?.tab === "replay" ? "replay" : "analysis";
          activeTab = tab;
          return { tab: activeTab };
        }
        if (action === "set_chart_mode") {
          const mode: TraceChartMode = payload?.mode === "bars" ? "bars" : "curve";
          chartMode = mode;
          return { mode: chartMode };
        }
        throw new Error(`Unknown trace-inspector action: ${action}`);
      },
    });

    return snapshot;
  };

  const scheduleRefresh = () => {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      renderPanel(null);
    }, 250);
    refreshTimer.unref?.();
  };

  return {
    name: "trace-inspector",
    version: "1.0.0",
    description:
      "Optional right-sidebar plugin for Agent trace analysis (latency, token/cache metrics, tool errors) and step-by-step timeline replay.",

    setup(api: PluginAPI, _config: AgentConfig) {
      apiRef = api;
      renderPanel(null);

      api.registerHooks({
        onSessionStart({ sessionId }) {
          activeSessionId = sessionId;
          pinnedSessionId = null;
          if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
          }
          renderPanel(null);
        },
        afterModelCall() {
          scheduleRefresh();
        },
        afterToolCall(_req, result) {
          scheduleRefresh();
          return result;
        },
      });

      api.registerCommand({
        name: "trace-panel",
        aliases: ["trace-replay"],
        description: "Refresh or inspect the current session trace summary in the sidebar panel",
        descriptionI18n: { zh: "刷新或查看右侧栏 Trace 回放分析面板摘要" },
        usage: "/trace-panel [sessionId]",
        execute(ctx) {
          const arg = ctx.args.trim();
          if (arg) {
            pinnedSessionId = arg;
          }
          const snap = renderPanel(null);
          if (!snap.summary) {
            ctx.print("No trace records found in this workspace yet.");
            return;
          }
          ctx.print(formatTraceSummary(snap.summary));
        },
      });
    },

    teardown() {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      apiRef?.removePanel("trace-inspector");
      apiRef = null;
    },
  };
}
