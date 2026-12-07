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

export interface TraceInspectorSnapshot {
  sessions: TraceSessionListItem[];
  selectedSessionId: string | null;
  summary: TraceSummary | null;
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
      records: [],
      totalRecords: 0,
      truncated: false,
    };
  }

  const allRecords = readTraceFile(matched.path);
  const summary = aggregateTrace(allRecords, matched.path);
  const truncated = allRecords.length > maxTimelineRecords;
  const records = truncated ? allRecords.slice(-maxTimelineRecords) : allRecords;

  return {
    sessions,
    selectedSessionId: matched.sessionId,
    summary,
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
  statusMessage: string | null,
): string {
  const { sessions, selectedSessionId, summary, records, totalRecords, truncated } = snapshot;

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
  const SUMMARY_TEXT = ${safeJsonForScript(summaryText)};

  let currentTab = ${safeJsonForScript(activeTab)};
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
  let selectedSessionId: string | null = null;
  let pinnedByUser = false;
  let activeTab: "analysis" | "replay" = "analysis";
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  const renderPanel = (statusMessage: string | null = null): TraceInspectorSnapshot => {
    const snapshot = loadTraceSnapshot(options.tracesDir, selectedSessionId, maxTimelineRecords);
    selectedSessionId = snapshot.selectedSessionId;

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
      html: renderTracePanelHtml(snapshot, activeTab, statusMessage),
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
          selectedSessionId = sid;
          pinnedByUser = true;
          return renderPanel(null);
        }
        if (action === "set_tab") {
          const tab = payload?.tab === "replay" ? "replay" : "analysis";
          activeTab = tab;
          return { tab: activeTab };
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
          if (!pinnedByUser) {
            selectedSessionId = sessionId;
          }
          scheduleRefresh();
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
            selectedSessionId = arg;
            pinnedByUser = true;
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
