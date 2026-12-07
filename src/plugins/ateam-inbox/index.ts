import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveHomeDir } from "../../config/loader.js";
import type { AgentConfig } from "../../config/types.js";
import { pickText } from "../../i18n/index.js";
import type { AgentPlugin, MCPServerStatus, PluginAPI } from "../types.js";

export interface ATeamInboxItem {
  deliveryId: string;
  messageId?: string;
  seq?: number;
  sender?: string;
  topic?: string;
  content: string;
  fileIds?: string[];
  createdAt?: string;
}

export interface ATeamPendingApproval {
  id: string;
  sender?: string;
  summary: string;
  createdAt?: string;
}

export interface ATeamInboxPluginOptions {
  /** Poll interval in milliseconds (default: 15000 or ACODE_ATEAM_POLL_INTERVAL_MS) */
  pollIntervalMs?: number;
  /** Auto-trigger agent turn when new messages arrive while idle (default: false or ACODE_ATEAM_AUTO_CONSUME=1) */
  autoConsume?: boolean;
  /** Optional explicit JSON path for persisting plugin settings (defaults to <homeDir>/ateam-inbox-settings.json) */
  settingsPath?: string | null;
  /** Coalesce debounce window for burst MCP push notifications in ms (default: 350) */
  pushCoalesceMs?: number;
}

interface PersistedATeamSettings {
  pollIntervalMs?: number;
  autoConsume?: boolean;
  running?: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const MIN_POLL_INTERVAL_MS = 3_000;
const MAX_POLL_INTERVAL_MS = 3_600_000;
/** Low-frequency safety-net sync interval used when native MCP resource push is active */
const PUSH_SAFETY_POLL_INTERVAL_MS = 120_000;
/** Short debounce window to batch back-to-back push notifications into one FIFO sync/turn */
const DEFAULT_PUSH_COALESCE_MS = 350;
/** Per-message and per-batch inline body caps for consume/handle prompts */
const MAX_INLINE_MESSAGE_CHARS = 1_600;
const MAX_INLINE_BATCH_CHARS = 6_000;
const ATEAM_INBOX_RESOURCE_URI = "ateam://inbox/pending";
const ATEAM_APPROVALS_RESOURCE_URI = "ateam://approvals/pending";
/** Must match the `name` returned by the plugin and therefore the auto-prompt resolver key */
const PLUGIN_NAME = "ateam-inbox";

export interface ATeamPanelServerData {
  serverName: string;
  connected: boolean;
  pushActive: boolean;
  error?: string;
  items: Array<{
    deliveryId: string;
    seq?: number;
    seqLabel: string;
    sender: string;
    topic?: string;
    content: string;
    handlePrompt: string;
    canAck: boolean;
  }>;
  approvals: Array<{
    id: string;
    sender: string;
    summary: string;
    reviewPrompt: string;
  }>;
}

export interface ATeamPanelData {
  running: boolean;
  pollIntervalSec: number;
  effectivePollSec: number;
  autoConsume: boolean;
  pushActive: boolean;
  servers: ATeamPanelServerData[];
}

/**
 * Static HTML shell rendered once inside the sandboxed iframe. Live inbox updates are pushed
 * incrementally via `window.acodePanel.onData` so scroll position and open Settings controls
 * are never reset when messages arrive or get acknowledged.
 */
const ATEAM_PANEL_TEMPLATE_HTML = `
<style>
  [hidden] { display: none !important; }
  body { padding: 8px 10px; }
  .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 8px; flex-wrap: wrap; }
  .toolbar-status { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; min-width: 0; }
  .meta { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono, ui-monospace, monospace); }
  .btn { height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg-surface); color: var(--text-primary); font-size: 12px; cursor: pointer; }
  .btn:hover:not(:disabled) { background: var(--bg-hover); }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn.primary { background: var(--accent); border-color: transparent; color: var(--accent-ink); }
  .btn.active { border-color: var(--accent); color: var(--accent); }
  .settings-box { margin-bottom: 10px; padding: 8px 9px; border-radius: 8px; border: 1px solid var(--border-strong); background: var(--bg-surface); display: flex; flex-direction: column; gap: 7px; }
  .settings-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; font-size: 12px; }
  .settings-input { width: 70px; height: 24px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg-canvas); color: var(--text-primary); font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; }
  .preset-group { display: flex; gap: 4px; flex-wrap: wrap; }
  .err-box { margin-bottom: 8px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--danger); background: var(--danger-soft); color: var(--danger); font-size: 12px; word-break: break-word; }
  .srv { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
  .srv-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; color: var(--text-secondary); }
  .srv-name { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
  .dot.ok { background: var(--success, #16a34a); }
  .dot.err { background: var(--danger, #dc2626); }
  .srv-err { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--danger); background: var(--danger-soft); color: var(--danger); font-size: 12px; }
  .subhead { font-size: 11px; font-weight: 600; color: var(--warning); margin-top: 4px; }
  .card { padding: 8px 9px; border-radius: 8px; border: 1px solid var(--border-hairline); background: var(--bg-surface); display: flex; flex-direction: column; gap: 5px; }
  .card.warn { border-color: var(--warning); }
  .card-head { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  .sender { font-weight: 600; font-size: 12px; }
  .pill { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill.push { background: var(--success-soft, rgba(22, 163, 74, 0.14)); color: var(--success, #16a34a); }
  .body { font-size: 12px; white-space: pre-wrap; word-break: break-word; color: var(--text-primary); }
  .row-actions { display: flex; gap: 6px; }
  .empty { font-size: 12px; color: var(--text-muted); padding: 4px 2px; }
</style>
<div class="toolbar">
  <div class="toolbar-status">
    <span id="push-pill" class="pill push" hidden>Push</span>
    <span id="toolbar-meta" class="meta">Loading...</span>
  </div>
  <div class="row-actions">
    <button class="btn" id="btn-settings" aria-expanded="false">Settings</button>
    <button class="btn" id="btn-refresh">Refresh</button>
  </div>
</div>
<div id="settings-box" class="settings-box" hidden>
  <div class="settings-row">
    <label for="input-interval">Poll interval (s)</label>
    <div class="row-actions">
      <input id="input-interval" class="settings-input" type="number" min="3" max="3600" value="15" />
      <button class="btn primary" id="btn-save-settings">Save</button>
    </div>
  </div>
  <div class="settings-row">
    <span class="meta">Presets</span>
    <div class="preset-group">
      <button class="btn" data-preset-sec="5">5s</button>
      <button class="btn" data-preset-sec="15">15s</button>
      <button class="btn" data-preset-sec="30">30s</button>
      <button class="btn" data-preset-sec="60">60s</button>
    </div>
  </div>
  <div class="settings-row">
    <label><input type="checkbox" id="chk-running" checked /> Fallback polling</label>
    <label><input type="checkbox" id="chk-auto" /> Auto-consume</label>
  </div>
</div>
<div id="err-box" class="err-box" hidden></div>
<div id="servers-root"></div>
<script>
(function () {
  var errBox = document.getElementById("err-box");
  var settingsBox = document.getElementById("settings-box");
  var btnSettings = document.getElementById("btn-settings");
  var toolbarMeta = document.getElementById("toolbar-meta");
  var pushPill = document.getElementById("push-pill");
  var intervalInput = document.getElementById("input-interval");
  var chkRunning = document.getElementById("chk-running");
  var chkAuto = document.getElementById("chk-auto");
  var serversRoot = document.getElementById("servers-root");

  function esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function showError(msg) {
    if (!errBox) return;
    errBox.textContent = msg || "Action failed";
    errBox.hidden = false;
  }
  function clearError() {
    if (!errBox) return;
    errBox.hidden = true;
    errBox.textContent = "";
  }

  function render(state) {
    if (!state || typeof state !== "object") return;
    if (pushPill) pushPill.hidden = !state.pushActive;
    if (toolbarMeta) {
      var modeLabel = state.pushActive
        ? state.running
          ? "Live (" + state.effectivePollSec + "s sync)"
          : "Live (push only)"
        : state.running
          ? "Polling " + state.pollIntervalSec + "s"
          : "Paused";
      toolbarMeta.textContent = modeLabel + " · FIFO · Auto: " + (state.autoConsume ? "ON" : "OFF");
    }
    if (intervalInput && document.activeElement !== intervalInput) {
      intervalInput.value = String(state.pollIntervalSec || 15);
    }
    if (chkRunning) chkRunning.checked = Boolean(state.running);
    if (chkAuto) chkAuto.checked = Boolean(state.autoConsume);
    document.querySelectorAll("[data-preset-sec]").forEach(function (btn) {
      var sec = Number(btn.getAttribute("data-preset-sec"));
      btn.classList.toggle("active", sec === state.pollIntervalSec);
    });
    if (!serversRoot) return;
    var servers = Array.isArray(state.servers) ? state.servers : [];
    var parts = [];
    for (var i = 0; i < servers.length; i++) {
      var srv = servers[i];
      var items = Array.isArray(srv.items) ? srv.items : [];
      var approvals = Array.isArray(srv.approvals) ? srv.approvals : [];
      var itemsHtml = items.length === 0
        ? '<div class="empty">' + (srv.connected ? "No unconsumed messages." : "Disconnected from MCP server.") + "</div>"
        : items.map(function (item) {
            return '<div class="card">'
              + '<div class="card-head">'
              + '<span class="pill">' + esc(item.seqLabel) + "</span>"
              + '<span class="sender">' + esc(item.sender) + "</span>"
              + (item.topic ? '<span class="pill">' + esc(item.topic) + "</span>" : "")
              + '<span class="meta">' + esc(item.deliveryId) + "</span>"
              + "</div>"
              + '<div class="body">' + esc(item.content) + "</div>"
              + '<div class="row-actions">'
              + '<button class="btn primary" data-prompt="' + esc(item.handlePrompt) + '">Handle</button>'
              + (item.canAck
                  ? '<button class="btn" data-ack-server="' + esc(srv.serverName) + '" data-ack-id="' + esc(item.deliveryId) + '">Ack</button>'
                  : "")
              + "</div>"
              + "</div>";
          }).join("");

      var approvalsHtml = approvals.length === 0
        ? ""
        : '<div class="subhead">Pending Approvals (' + approvals.length + ")</div>"
          + approvals.map(function (a) {
              return '<div class="card warn">'
                + '<div class="card-head">'
                + '<span class="sender">' + esc(a.sender) + "</span>"
                + '<span class="meta">' + esc(a.id) + "</span>"
                + "</div>"
                + '<div class="body">' + esc(a.summary) + "</div>"
                + '<div class="row-actions">'
                + '<button class="btn primary" data-prompt="' + esc(a.reviewPrompt) + '">Review</button>'
                + "</div>"
                + "</div>";
            }).join("");

      var errBanner = srv.error
        ? '<div class="srv-err"><span>' + esc(srv.error) + '</span>'
          + '<button class="btn" data-reconnect-server="' + esc(srv.serverName) + '">Reconnect</button></div>'
        : "";

      parts.push(
        '<section class="srv">'
        + '<div class="srv-head">'
        + '<span class="srv-name">'
        + '<span class="dot ' + (srv.connected ? "ok" : "err") + '" title="' + (srv.connected ? "Connected" : "Disconnected") + '"></span>'
        + "<strong>" + esc(srv.serverName) + "</strong>"
        + (srv.pushActive ? '<span class="pill push">Push</span>' : "")
        + "</span>"
        + '<span class="meta">' + items.length + " msg · " + approvals.length + " approval</span>"
        + "</div>"
        + errBanner
        + itemsHtml
        + approvalsHtml
        + "</section>"
      );
    }
    serversRoot.innerHTML = parts.join("");
  }

  btnSettings?.addEventListener("click", function () {
    if (!settingsBox) return;
    settingsBox.hidden = !settingsBox.hidden;
    var isOpen = !settingsBox.hidden;
    btnSettings.classList.toggle("active", isOpen);
    btnSettings.setAttribute("aria-expanded", String(isOpen));
  });

  document.querySelectorAll("[data-preset-sec]").forEach(function (el) {
    el.addEventListener("click", function () {
      var sec = Number(el.getAttribute("data-preset-sec"));
      if (intervalInput) intervalInput.value = String(sec);
      clearError();
      window.acodePanel.invoke("set_settings", {
        pollIntervalSec: sec,
        running: chkRunning ? chkRunning.checked : true,
        autoConsume: chkAuto ? chkAuto.checked : false
      }).catch(function (err) { showError(err && err.message ? err.message : String(err)); });
    });
  });

  document.getElementById("btn-save-settings")?.addEventListener("click", function (e) {
    var b = e.currentTarget; b.disabled = true; clearError();
    var sec = Number(intervalInput ? intervalInput.value : 15);
    window.acodePanel.invoke("set_settings", {
      pollIntervalSec: sec,
      running: chkRunning ? chkRunning.checked : true,
      autoConsume: chkAuto ? chkAuto.checked : false
    })
      .catch(function (err) { showError(err && err.message ? err.message : String(err)); })
      .finally(function () { b.disabled = false; });
  });

  document.getElementById("btn-refresh")?.addEventListener("click", function (e) {
    var b = e.currentTarget; b.disabled = true; clearError();
    window.acodePanel.invoke("refresh")
      .catch(function (err) { showError(err && err.message ? err.message : String(err)); })
      .finally(function () { b.disabled = false; });
  });

  serversRoot?.addEventListener("click", function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!target) return;
    if (target.hasAttribute("data-prompt")) {
      window.acodePanel.sendPrompt(target.getAttribute("data-prompt") || "");
      return;
    }
    if (target.hasAttribute("data-ack-id")) {
      target.disabled = true; clearError();
      window.acodePanel.invoke("ack", {
        serverName: target.getAttribute("data-ack-server"),
        deliveryId: target.getAttribute("data-ack-id")
      }).catch(function (err) {
        target.disabled = false;
        showError(err && err.message ? err.message : String(err));
      });
      return;
    }
    if (target.hasAttribute("data-reconnect-server")) {
      target.disabled = true; clearError();
      window.acodePanel.invoke("reconnect", {
        serverName: target.getAttribute("data-reconnect-server")
      }).catch(function (err) {
        target.disabled = false;
        showError(err && err.message ? err.message : String(err));
      });
    }
  });

  window.acodePanel.onData(render);
})();
</script>`;

interface DiscoveredATeamServer {
  serverName: string;
  pollToolName: string;
  approvalsToolName?: string;
  ackToolName?: string;
}

function parseTimestampMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Deterministic FIFO ordering for ATeam inbox deliveries:
 * 1. Numeric `seq` ascending (when both items have `seq`)
 * 2. `createdAt` timestamp ascending (when both parse to valid dates)
 * 3. `deliveryId` lexicographical ascending as final tie-breaker
 */
export function sortInboxItemsFifo(items: ATeamInboxItem[]): ATeamInboxItem[] {
  return [...items].sort((a, b) => {
    if (typeof a.seq === "number" && typeof b.seq === "number" && a.seq !== b.seq) {
      return a.seq - b.seq;
    }
    const ta = parseTimestampMs(a.createdAt);
    const tb = parseTimestampMs(b.createdAt);
    if (ta !== null && tb !== null && ta !== tb) {
      return ta - tb;
    }
    if (typeof a.seq === "number" && typeof b.seq !== "number") return -1;
    if (typeof a.seq !== "number" && typeof b.seq === "number") return 1;
    return a.deliveryId.localeCompare(b.deliveryId);
  });
}

function sortApprovalsFifo(list: ATeamPendingApproval[]): ATeamPendingApproval[] {
  return [...list].sort((a, b) => {
    const ta = parseTimestampMs(a.createdAt);
    const tb = parseTimestampMs(b.createdAt);
    if (ta !== null && tb !== null && ta !== tb) {
      return ta - tb;
    }
    return a.id.localeCompare(b.id);
  });
}

function parsePollInboxOutput(raw: string): ATeamInboxItem[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items)
    ? obj.items
    : Array.isArray(obj.messages)
      ? obj.messages
      : Array.isArray(parsed)
        ? parsed
        : [];

  const items: ATeamInboxItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const delivery =
      rec.delivery && typeof rec.delivery === "object"
        ? (rec.delivery as Record<string, unknown>)
        : undefined;
    const msg =
      rec.message && typeof rec.message === "object"
        ? (rec.message as Record<string, unknown>)
        : rec;
    const deliveryId = String(
      delivery?.id ?? rec.delivery_id ?? rec.deliveryId ?? rec.id ?? msg.id ?? msg.message_id ?? "",
    ).trim();
    if (!deliveryId) continue;

    const seqRaw = delivery?.message_seq ?? rec.seq ?? msg.seq;
    const seq = typeof seqRaw === "number" && Number.isFinite(seqRaw) ? seqRaw : undefined;
    const senderRaw =
      msg.sender_name ??
      msg.from_agent_name ??
      msg.from_name ??
      msg.from_agent_id ??
      msg.sender ??
      rec.from_agent_name ??
      rec.sender;
    const topicRaw = msg.title ?? msg.topic ?? msg.subject ?? msg.kind ?? msg.type ?? rec.topic;
    const contentRaw =
      msg.body ?? msg.content ?? msg.text ?? msg.summary ?? rec.content ?? rec.body ?? "";
    const content =
      typeof contentRaw === "string" ? contentRaw.trim() : JSON.stringify(contentRaw ?? "").trim();
    const createdAtRaw = msg.created_at ?? msg.createdAt ?? delivery?.created_at ?? rec.created_at;
    const messageIdRaw = delivery?.message_id ?? msg.id ?? msg.message_id;
    const rawFileIds = Array.isArray(msg.file_ids)
      ? msg.file_ids
      : Array.isArray(rec.file_ids)
        ? rec.file_ids
        : [];
    const fileIds = rawFileIds.filter((f): f is string => typeof f === "string" && f.trim() !== "");

    items.push({
      deliveryId,
      ...(typeof messageIdRaw === "string" && messageIdRaw.trim()
        ? { messageId: messageIdRaw.trim() }
        : {}),
      seq,
      sender: typeof senderRaw === "string" && senderRaw.trim() ? senderRaw.trim() : undefined,
      topic: typeof topicRaw === "string" && topicRaw.trim() ? topicRaw.trim() : undefined,
      content: content || "(empty message)",
      ...(fileIds.length > 0 ? { fileIds } : {}),
      createdAt:
        typeof createdAtRaw === "string" && createdAtRaw.trim() ? createdAtRaw.trim() : undefined,
    });
  }
  return sortInboxItemsFifo(items);
}

function parsePendingApprovalsOutput(raw: string): ATeamPendingApproval[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;
  const rawList = Array.isArray(obj.approvals)
    ? obj.approvals
    : Array.isArray(obj.items)
      ? obj.items
      : [];

  const list: ATeamPendingApproval[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = String(rec.id ?? rec.approval_id ?? rec.message_id ?? "").trim();
    if (!id) continue;
    const senderRaw = rec.from_agent_name ?? rec.requester ?? rec.sender;
    const summaryRaw = rec.summary ?? rec.content ?? rec.reason ?? rec.topic ?? id;
    const createdAtRaw = rec.created_at ?? rec.createdAt;
    list.push({
      id,
      sender: typeof senderRaw === "string" && senderRaw.trim() ? senderRaw.trim() : undefined,
      summary: typeof summaryRaw === "string" ? summaryRaw.trim() : JSON.stringify(summaryRaw),
      createdAt: typeof createdAtRaw === "string" ? createdAtRaw : undefined,
    });
  }
  return sortApprovalsFifo(list);
}

function clampPollIntervalMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_POLL_INTERVAL_MS;
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, Math.round(ms)));
}

function loadPersistedSettings(filePath: string | null): PersistedATeamSettings | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedATeamSettings;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function savePersistedSettings(filePath: string | null, settings: PersistedATeamSettings): void {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(settings, null, 2), "utf8");
  } catch {
    // Best-effort persistence
  }
}

function clipPreview(text: string, maxLen = 120): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

/**
 * Proactive ATeam MCP Inbox plugin built purely on the generic PluginAPI:
 * - Auto-discovers any connected MCP server exposing `poll_inbox` via `api.listTools()`
 * - Periodically peeks the durable inbox (`peek: true`) via `api.executeTool()`
 * - Enforces deterministic FIFO ordering (`seq` -> `createdAt` -> `deliveryId`)
 * - Pushes declarative notifications & action buttons via `api.notify()`
 * - Maintains a live topbar status pill via `api.setStatusItem()`
 * - Injects FIFO-ordered pending inbox summary into LLM context via `onContextBuild`
 * - Exposes `/ateam` slash command & panel Settings UI for poll interval, pause/resume, and auto-consume
 */
export function createATeamInboxPlugin(options: ATeamInboxPluginOptions = {}): AgentPlugin {
  const envInterval = Number(process.env.ACODE_ATEAM_POLL_INTERVAL_MS);
  let pollIntervalMs = clampPollIntervalMs(
    options.pollIntervalMs ??
      (Number.isFinite(envInterval) && envInterval >= MIN_POLL_INTERVAL_MS
        ? envInterval
        : DEFAULT_POLL_INTERVAL_MS),
  );
  let autoConsume =
    options.autoConsume ??
    (process.env.ACODE_ATEAM_AUTO_CONSUME === "1" ||
      process.env.ACODE_ATEAM_AUTO_CONSUME === "true");

  let settingsFilePath: string | null = options.settingsPath ?? null;
  const pushCoalesceMs =
    typeof options.pushCoalesceMs === "number" && Number.isFinite(options.pushCoalesceMs)
      ? Math.max(0, Math.round(options.pushCoalesceMs))
      : DEFAULT_PUSH_COALESCE_MS;
  let apiRef: PluginAPI | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeTimerIntervalMs: number | null = null;
  let unsubscribeMcp: (() => void) | null = null;
  let unsubscribeMcpNotification: (() => void) | null = null;
  let polling = false;
  let activePollPromise: Promise<{
    servers: number;
    totalMessages: number;
    totalApprovals: number;
  }> | null = null;
  let recheckAfterPoll = false;
  let running = false;

  const persistCurrentSettings = () => {
    savePersistedSettings(settingsFilePath, {
      pollIntervalMs,
      autoConsume,
      running,
    });
  };

  const seenDeliveryIdsByServer = new Map<string, Set<string>>();
  const seenApprovalIdsByServer = new Map<string, Set<string>>();
  const latestItemsByServer = new Map<string, ATeamInboxItem[]>();
  const latestApprovalsByServer = new Map<string, ATeamPendingApproval[]>();
  const knownServers = new Map<string, DiscoveredATeamServer>();
  const serverErrors = new Map<string, string>();
  const pushSubscriptions = new Map<string, Array<() => Promise<void>>>();
  const hasInboxResource = new Set<string>();
  const hasApprovalsResource = new Set<string>();
  let ensuringPush = false;
  let recheckPushAfterEnsure = false;
  let lastPollAt: string | null = null;

  const matchesServerName = (statusName: string, serverName: string): boolean =>
    statusName === serverName || statusName.replace(/[^a-zA-Z0-9_-]/g, "_") === serverName;

  const findMcpStatus = (serverName: string): MCPServerStatus | undefined => {
    if (!apiRef) return undefined;
    return apiRef.listMcpStatus().find((s) => matchesServerName(s.name, serverName));
  };

  const ensureServerConnected = async (
    serverName: string,
    forceProbe = false,
  ): Promise<{ connected: boolean; error?: string }> => {
    if (!apiRef) return { connected: false, error: "Plugin is not initialized." };
    const current = findMcpStatus(serverName);
    if (!current) {
      // No MCPManager entry (e.g. direct ToolRegistry mock in unit tests)
      return { connected: true };
    }
    if (current.connected && !forceProbe) {
      return { connected: true };
    }
    const updatedList = await apiRef.checkMcpConnection(current.name, { autoReconnect: true });
    const updated = updatedList.find((s) => matchesServerName(s.name, serverName));
    if (updated?.connected) {
      serverErrors.delete(serverName);
      return { connected: true };
    }
    const errText = updated?.error ?? current.error ?? "MCP server is disconnected";
    serverErrors.set(serverName, errText);
    return { connected: false, error: errText };
  };

  const discoverServers = (): DiscoveredATeamServer[] => {
    if (!apiRef) return [];
    const tools = apiRef.listTools();
    const toolNames = new Set(tools.map((t) => t.name));
    const found: DiscoveredATeamServer[] = [];

    for (const tool of tools) {
      if (tool.category !== "mcp") continue;
      const match = /^mcp__(.+)__poll_inbox$/.exec(tool.name);
      if (!match?.[1]) continue;
      const serverName = match[1];
      const approvalsName = `mcp__${serverName}__list_pending_approvals`;
      const ackName = `mcp__${serverName}__ack_message`;
      const entry: DiscoveredATeamServer = {
        serverName,
        pollToolName: tool.name,
        ...(toolNames.has(approvalsName) ? { approvalsToolName: approvalsName } : {}),
        ...(toolNames.has(ackName) ? { ackToolName: ackName } : {}),
      };
      found.push(entry);
      knownServers.set(serverName, entry);
    }
    return found;
  };

  const listTrackedServers = (): DiscoveredATeamServer[] => {
    const active = discoverServers();
    const byName = new Map(active.map((s) => [s.serverName, s]));
    // Keep previously discovered ATeam servers visible while disconnected so user can see status & reconnect
    for (const [name, cached] of knownServers.entries()) {
      if (!byName.has(name)) {
        const mcpStatus = findMcpStatus(name);
        if (mcpStatus) {
          byName.set(name, cached);
        }
      }
    }
    return [...byName.values()];
  };

  const isServerPushActive = (serverName: string): boolean => {
    const st = findMcpStatus(serverName);
    return Boolean(
      st?.connected && st.supportsResourceSubscribe && pushSubscriptions.has(serverName),
    );
  };

  const computeEffectivePollIntervalMs = (): number => {
    const servers = discoverServers();
    if (servers.length > 0 && servers.every((srv) => isServerPushActive(srv.serverName))) {
      return Math.max(pollIntervalMs, PUSH_SAFETY_POLL_INTERVAL_MS);
    }
    return pollIntervalMs;
  };

  const rescheduleTimerIfNeeded = () => {
    if (!running) return;
    const nextInterval = computeEffectivePollIntervalMs();
    if (timer && activeTimerIntervalMs === nextInterval) return;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    activeTimerIntervalMs = nextInterval;
    timer = setInterval(() => {
      if (discoverServers().length > 0) {
        void pollOnce(true).catch(() => {});
      }
    }, nextInterval);
    timer.unref?.();
  };

  const ensurePushSubscriptions = async (): Promise<boolean> => {
    if (!apiRef) return false;
    if (ensuringPush) {
      recheckPushAfterEnsure = true;
      return false;
    }
    ensuringPush = true;
    let changed = false;
    try {
      const servers = discoverServers();
      for (const srv of servers) {
        const st = findMcpStatus(srv.serverName);
        if (!st?.connected || !st.supportsResourceSubscribe) continue;
        if (pushSubscriptions.has(srv.serverName)) continue;

        const resources = await apiRef.listMcpResources(srv.serverName).catch(() => []);
        const uris = new Set(resources.map((r) => r.uri));
        const targetUris: string[] = [];
        if (uris.has(ATEAM_INBOX_RESOURCE_URI)) {
          hasInboxResource.add(srv.serverName);
          targetUris.push(ATEAM_INBOX_RESOURCE_URI);
        }
        if (uris.has(ATEAM_APPROVALS_RESOURCE_URI)) {
          hasApprovalsResource.add(srv.serverName);
          targetUris.push(ATEAM_APPROVALS_RESOURCE_URI);
        }
        if (targetUris.length === 0) continue;

        const unsubs: Array<() => Promise<void>> = [];
        for (const uri of targetUris) {
          try {
            const unsub = await apiRef.subscribeMcpResource(srv.serverName, uri);
            unsubs.push(unsub);
          } catch {
            // Fall back to polling if subscribe fails on this server
          }
        }
        if (unsubs.length > 0) {
          pushSubscriptions.set(srv.serverName, unsubs);
          changed = true;
        }
      }
    } finally {
      ensuringPush = false;
    }

    if (changed) {
      rescheduleTimerIfNeeded();
      syncStatusAndPanel();
    }

    if (recheckPushAfterEnsure) {
      recheckPushAfterEnsure = false;
      const moreChanged = await ensurePushSubscriptions();
      return changed || moreChanged;
    }
    return changed;
  };

  const syncStatusAndPanel = () => {
    if (!apiRef) return;
    const servers = listTrackedServers();
    const totalMessages = [...latestItemsByServer.values()].reduce((s, l) => s + l.length, 0);
    const totalApprovals = [...latestApprovalsByServer.values()].reduce((s, l) => s + l.length, 0);
    const total = totalMessages + totalApprovals;
    const disconnectedServers = servers.filter((srv) => {
      const st = findMcpStatus(srv.serverName);
      return st ? !st.connected : false;
    });

    if (total === 0 && disconnectedServers.length === 0) {
      apiRef.removeStatusItem("ateam-inbox");
    } else if (disconnectedServers.length > 0 && total === 0) {
      apiRef.setStatusItem({
        id: "ateam-inbox",
        label: "ATeam Offline",
        labelI18n: { zh: "ATeam 断联" },
        tooltip: `ATeam MCP disconnected (${disconnectedServers.map((s) => s.serverName).join(", ")}) — click to open panel & reconnect`,
        tooltipI18n: {
          zh: `ATeam MCP 已断开（${disconnectedServers.map((s) => s.serverName).join("、")}）— 点击打开面板重连`,
        },
        tone: "danger",
        action: { kind: "open_panel", payload: "ateam-inbox" },
      });
    } else {
      apiRef.setStatusItem({
        id: "ateam-inbox",
        label: `ATeam ${total}`,
        labelI18n: { zh: `ATeam ${total}` },
        tooltip: `${totalMessages} unconsumed message(s), ${totalApprovals} pending approval(s) — click to open panel`,
        tooltipI18n: {
          zh: `${totalMessages} 条未消费消息，${totalApprovals} 条待审批 — 点击打开面板`,
        },
        tone: disconnectedServers.length > 0 ? "danger" : totalApprovals > 0 ? "warning" : "accent",
        action: { kind: "open_panel", payload: "ateam-inbox" },
      });
    }

    if (servers.length === 0) {
      apiRef.removePanel("ateam-inbox");
      return;
    }

    const panelServers: ATeamPanelServerData[] = servers.map((srv) => {
      const mcpStatus = findMcpStatus(srv.serverName);
      const isConnected = mcpStatus ? mcpStatus.connected : true;
      const errMsg = !isConnected
        ? (mcpStatus?.error ?? serverErrors.get(srv.serverName) ?? "MCP connection lost")
        : serverErrors.get(srv.serverName);
      const items = latestItemsByServer.get(srv.serverName) ?? [];
      const approvals = latestApprovalsByServer.get(srv.serverName) ?? [];

      return {
        serverName: srv.serverName,
        connected: isConnected,
        pushActive: isServerPushActive(srv.serverName),
        ...(errMsg ? { error: errMsg } : {}),
        items: items.map((item, idx) => {
          const seqLabel = typeof item.seq === "number" ? `#${item.seq}` : `#${idx + 1}`;
          const handlePrompt = buildSingleHandlePrompt(srv, item, idx);
          return {
            deliveryId: item.deliveryId,
            ...(typeof item.seq === "number" ? { seq: item.seq } : {}),
            seqLabel,
            sender: item.sender ?? "unknown",
            ...(item.topic ? { topic: item.topic } : {}),
            content: item.content,
            handlePrompt,
            canAck: Boolean(srv.ackToolName),
          };
        }),
        approvals: approvals.map((a) => ({
          id: a.id,
          sender: a.sender ?? "approval",
          summary: a.summary,
          reviewPrompt: `Inspect pending ATeam approval ${a.id} via ${srv.approvalsToolName ?? "list_pending_approvals"} and help review it.`,
        })),
      };
    });

    const pollIntervalSec = Math.round(pollIntervalMs / 1000);
    const effectivePollSec = Math.round(computeEffectivePollIntervalMs() / 1000);
    const allPushActive =
      panelServers.length > 0 && panelServers.every((s) => s.connected && s.pushActive);

    const panelData: ATeamPanelData = {
      running,
      pollIntervalSec,
      effectivePollSec,
      autoConsume,
      pushActive: allPushActive,
      servers: panelServers,
    };

    apiRef.registerPanel({
      id: "ateam-inbox",
      title: "ATeam Inbox",
      titleI18n: { zh: "ATeam 收件箱" },
      icon: "inbox",
      placement: "sidebar",
      badge: total > 0 ? String(total) : disconnectedServers.length > 0 ? "!" : undefined,
      html: ATEAM_PANEL_TEMPLATE_HTML,
      data: panelData,
      onAction: async ({ action, payload }) => {
        if (action === "refresh") {
          for (const srv of listTrackedServers()) {
            const st = findMcpStatus(srv.serverName);
            if (st && !st.connected) {
              await ensureServerConnected(srv.serverName, true);
            }
          }
          await ensurePushSubscriptions();
          return await pollOnce(false, { waitIfBusy: true });
        }
        if (action === "set_settings") {
          if (typeof payload?.pollIntervalSec === "number") {
            const sec = payload.pollIntervalSec;
            if (!Number.isFinite(sec) || sec < 3 || sec > 3600) {
              throw new Error("Poll interval must be between 3 and 3600 seconds.");
            }
            pollIntervalMs = clampPollIntervalMs(sec * 1000);
          } else if (typeof payload?.pollIntervalMs === "number") {
            const ms = payload.pollIntervalMs;
            if (!Number.isFinite(ms) || ms < MIN_POLL_INTERVAL_MS || ms > MAX_POLL_INTERVAL_MS) {
              throw new Error("Poll interval must be between 3 and 3600 seconds.");
            }
            pollIntervalMs = clampPollIntervalMs(ms);
          }
          if (typeof payload?.autoConsume === "boolean") {
            autoConsume = payload.autoConsume;
          }
          if (typeof payload?.running === "boolean") {
            if (payload.running) {
              startPolling();
            } else {
              stopPolling();
            }
          } else if (running) {
            startPolling();
          }
          persistCurrentSettings();
          syncStatusAndPanel();
          return {
            pollIntervalMs,
            pollIntervalSec: Math.round(pollIntervalMs / 1000),
            autoConsume,
            running,
          };
        }
        if (action === "reconnect") {
          const serverName = typeof payload?.serverName === "string" ? payload.serverName : "";
          const check = serverName
            ? await ensureServerConnected(serverName, true)
            : { connected: true };
          if (!serverName && apiRef) {
            await apiRef.checkMcpConnection(undefined, { autoReconnect: true });
          }
          await ensurePushSubscriptions();
          await pollOnce(false, { waitIfBusy: true });
          syncStatusAndPanel();
          if (serverName && !check.connected) {
            throw new Error(
              `MCP server "${serverName}" reconnect failed: ${check.error ?? "disconnected"}`,
            );
          }
          return { reconnected: true, serverName: serverName || "all" };
        }
        if (action === "toggle_auto") {
          autoConsume = !autoConsume;
          persistCurrentSettings();
          syncStatusAndPanel();
          return { autoConsume };
        }
        if (action === "ack") {
          const serverName = typeof payload?.serverName === "string" ? payload.serverName : "";
          const deliveryId = typeof payload?.deliveryId === "string" ? payload.deliveryId : "";
          if (!serverName || !deliveryId || !apiRef) {
            throw new Error("Unable to acknowledge message: missing server or deliveryId.");
          }
          const conn = await ensureServerConnected(serverName, false);
          if (!conn.connected) {
            syncStatusAndPanel();
            throw new Error(
              `MCP server "${serverName}" is disconnected: ${conn.error ?? "unable to reach server"}`,
            );
          }
          const srv = discoverServers().find((s) => s.serverName === serverName);
          if (!srv?.ackToolName) {
            const probe = await ensureServerConnected(serverName, true);
            syncStatusAndPanel();
            throw new Error(
              probe.connected
                ? `Ack tool is unavailable on MCP server "${serverName}".`
                : `MCP server "${serverName}" is disconnected: ${probe.error ?? "reconnect failed"}`,
            );
          }
          const res = await apiRef.executeTool(
            srv.ackToolName,
            { delivery_id: deliveryId },
            AbortSignal.timeout(10_000),
          );
          if (res.isError) {
            // Probe connection in case the error was caused by a dropped MCP session
            const probe = await ensureServerConnected(serverName, true);
            serverErrors.set(
              serverName,
              probe.connected ? res.content : (probe.error ?? res.content),
            );
            syncStatusAndPanel();
            throw new Error(res.content);
          }
          serverErrors.delete(serverName);
          // Optimistically remove the acknowledged delivery so UI updates immediately even if a background poll is in-flight
          const prevItems = latestItemsByServer.get(serverName) ?? [];
          const nextItems = prevItems.filter((item) => item.deliveryId !== deliveryId);
          latestItemsByServer.set(serverName, nextItems);
          if (
            nextItems.length === 0 &&
            (latestApprovalsByServer.get(serverName)?.length ?? 0) === 0
          ) {
            apiRef.dismissNotification(`ateam-inbox:${serverName}`);
          }
          syncStatusAndPanel();
          await pollOnce(false, { waitIfBusy: true });
          return { acked: deliveryId };
        }
        throw new Error(`Unknown panel action: ${action}`);
      },
    });
  };

  const formatInlineMessageBlock = (
    item: ATeamInboxItem,
    idx: number,
    maxChars: number,
  ): { block: string; truncated: boolean } => {
    const seqLabel = typeof item.seq === "number" ? `#${item.seq}` : `#${idx + 1}`;
    const sender = item.sender ?? "teammate";
    const topicPart = item.topic ? ` | title: ${item.topic}` : "";
    const filesPart =
      item.fileIds && item.fileIds.length > 0 ? ` | file_ids: [${item.fileIds.join(", ")}]` : "";
    const truncated = item.content.length > maxChars;
    const bodyText = truncated ? `${item.content.slice(0, maxChars)}… [truncated]` : item.content;
    return {
      block: `[${idx + 1}] (${seqLabel}) delivery_id=${item.deliveryId} | from=${sender}${topicPart}${filesPart}\n${bodyText}`,
      truncated,
    };
  };

  const buildSingleHandlePrompt = (
    srv: DiscoveredATeamServer,
    item: ATeamInboxItem,
    idx: number,
  ): string => {
    const { block, truncated } = formatInlineMessageBlock(item, idx, MAX_INLINE_MESSAGE_CHARS);
    const ackTool = srv.ackToolName ?? "ack_message";
    const pushNote = isServerPushActive(srv.serverName)
      ? ` MCP real-time push is active — after replying/acknowledging, finish your turn normally and do NOT loop or sleep calling ${srv.pollToolName} to wait for replies.`
      : "";
    const fetchHint = truncated
      ? `The message body above was truncated; call ${srv.pollToolName} (peek: false) if you need the full text.`
      : `The full message content is already provided below from live ATeam sync — do NOT call ${srv.pollToolName} again unless you need extra metadata.`;
    return `[ATeam Inbox: ${srv.serverName}] Handle this message, reply via send_message if appropriate, and acknowledge it with ${ackTool}(delivery_id="${item.deliveryId}"). ${fetchHint}${pushNote}\n\n${block}`;
  };

  /**
   * Builds the consume prompt from *current* cached state, inlining message bodies directly
   * so the agent can respond & ack without spending an extra LLM round-trip on `poll_inbox`.
   *
   * Returns `null` when nothing is pending, which is how a deferred auto-prompt signals
   * "already handled, skip the turn". Deliberately reads `latestItemsByServer` rather than
   * a snapshot captured earlier so a queued tick can never replay an acked delivery.
   */
  const buildConsumePrompt = (srv: DiscoveredATeamServer): string | null => {
    const items = sortInboxItemsFifo(latestItemsByServer.get(srv.serverName) ?? []);
    const approvals = latestApprovalsByServer.get(srv.serverName) ?? [];
    if (items.length === 0 && approvals.length === 0) return null;

    const ackTool = srv.ackToolName ?? "ack_message";
    const sections: string[] = [];
    let anyTruncated = false;

    if (items.length > 0) {
      let remainingBudget = MAX_INLINE_BATCH_CHARS;
      const blocks: string[] = [];
      for (const [idx, item] of items.entries()) {
        const cap = Math.min(MAX_INLINE_MESSAGE_CHARS, Math.max(240, remainingBudget));
        const { block, truncated } = formatInlineMessageBlock(item, idx, cap);
        if (truncated) anyTruncated = true;
        blocks.push(block);
        remainingBudget = Math.max(0, remainingBudget - block.length);
      }
      sections.push(`Messages (FIFO order):\n${blocks.join("\n\n")}`);
    }

    if (approvals.length > 0) {
      const appLines = approvals.map(
        (a, idx) =>
          `[${idx + 1}] approval_id=${a.id} | from=${a.sender ?? "approval"}: ${clipPreview(a.summary, 300)}`,
      );
      sections.push(
        `Pending Approvals${srv.approvalsToolName ? ` (inspect/review via ${srv.approvalsToolName} / review_approval)` : ""}:\n${appLines.join("\n")}`,
      );
    }

    const orderedDeliveryHint =
      items.length > 0
        ? ` Process and acknowledge them strictly in FIFO order (oldest first): ${items
            .map((m, idx) =>
              typeof m.seq === "number"
                ? `#${m.seq} (${m.deliveryId})`
                : `#${idx + 1} (${m.deliveryId})`,
            )
            .join(" -> ")}.`
        : "";
    const fetchHint =
      items.length === 0
        ? ""
        : anyTruncated
          ? ` Some message bodies were truncated; call ${srv.pollToolName} (peek: false) only if you need the full text.`
          : ` Full message contents are already included below from live ATeam sync — skip calling ${srv.pollToolName} unless you need extra metadata or attachments.`;
    const pushNote = isServerPushActive(srv.serverName)
      ? ` MCP real-time push is active — after replying and acknowledging, finish your turn and do NOT loop or sleep calling ${srv.pollToolName} to wait for teammate replies.`
      : "";

    return `[ATeam Inbox: ${srv.serverName}] Handle the pending ATeam inbox items below.${orderedDeliveryHint}${fetchHint} Reply if appropriate and acknowledge each processed delivery with ${ackTool} before moving to the next.${pushNote}\n\n${sections.join("\n\n")}`;
  };

  /**
   * Reacts to the agent's own MCP tool calls so the status pill, panel, and the
   * `onContextBuild` reminder drop acked deliveries immediately instead of waiting for the
   * next poll tick (up to one full `pollIntervalMs` of stale "unconsumed" state).
   *
   * Only cacheable:false context is affected, so the prompt prefix cache is untouched.
   */
  const handleToolCallSettled = (toolName: string, args: Record<string, unknown>) => {
    const match = /^mcp__(.+)__(ack_message|nack_message|review_approval)$/.exec(toolName);
    if (!match) return;
    const matchedServer = match[1];
    const actionName = match[2];

    // Only `ack_message` removes a delivery optimistically; `nack_message` returns it to
    // pending and `review_approval` updates approvals, so both rely on the reconciling poll.
    if (actionName === "ack_message") {
      const deliveryId = typeof args.delivery_id === "string" ? args.delivery_id : null;
      if (deliveryId) {
        const targetServers =
          matchedServer && latestItemsByServer.has(matchedServer)
            ? [matchedServer]
            : [...latestItemsByServer.keys()];
        for (const serverName of targetServers) {
          const items = latestItemsByServer.get(serverName) ?? [];
          const nextItems = items.filter((item) => item.deliveryId !== deliveryId);
          if (nextItems.length === items.length) continue;
          latestItemsByServer.set(serverName, nextItems);
          if (
            nextItems.length === 0 &&
            (latestApprovalsByServer.get(serverName)?.length ?? 0) === 0
          ) {
            apiRef?.dismissNotification(`ateam-inbox:${serverName}`);
          }
        }
        syncStatusAndPanel();
      }
    }

    // Reconcile with server truth in the background; if a poll is already in-flight, mark a
    // trailing recheck so this settlement is never silently dropped.
    void pollOnce(false, { scheduleIfBusy: true }).catch(() => {});
  };

  const pollOnce = async (
    notifyOnNew = true,
    pollOptions?: { waitIfBusy?: boolean; scheduleIfBusy?: boolean },
  ): Promise<{
    servers: number;
    totalMessages: number;
    totalApprovals: number;
  }> => {
    if (!apiRef) {
      return { servers: 0, totalMessages: 0, totalApprovals: 0 };
    }
    if (polling && activePollPromise) {
      if (pollOptions?.waitIfBusy) {
        await activePollPromise.catch(() => {});
        // Re-poll once against live server state now that the previous tick has settled
        if (!polling) {
          return await pollOnce(notifyOnNew);
        }
      } else if (pollOptions?.scheduleIfBusy) {
        recheckAfterPoll = true;
      }
      return {
        servers: discoverServers().length,
        totalMessages: [...latestItemsByServer.values()].reduce((s, l) => s + l.length, 0),
        totalApprovals: [...latestApprovalsByServer.values()].reduce((s, l) => s + l.length, 0),
      };
    }
    polling = true;

    const run = (async () => {
      try {
        const servers = discoverServers();
        lastPollAt = new Date().toISOString();

        for (const srv of servers) {
          let inboxRaw: string | null = null;
          if (hasInboxResource.has(srv.serverName)) {
            const resContents = await apiRef
              .readMcpResource(srv.serverName, ATEAM_INBOX_RESOURCE_URI)
              .catch(() => []);
            const firstText = resContents.find((c) => typeof c.text === "string")?.text;
            if (typeof firstText === "string") {
              inboxRaw = firstText;
            }
          }
          if (inboxRaw === null) {
            const pollRes = await apiRef.executeTool(
              srv.pollToolName,
              { peek: true, limit: 25 },
              AbortSignal.timeout(10_000),
            );
            if (pollRes.isError) {
              serverErrors.set(srv.serverName, pollRes.content);
              await ensureServerConnected(srv.serverName, true);
              continue;
            }
            inboxRaw = pollRes.content;
          }
          serverErrors.delete(srv.serverName);
          const items = parsePollInboxOutput(inboxRaw);
          latestItemsByServer.set(srv.serverName, items);

          let approvals: ATeamPendingApproval[] = [];
          let approvalsRaw: string | null = null;
          if (hasApprovalsResource.has(srv.serverName)) {
            const appContents = await apiRef
              .readMcpResource(srv.serverName, ATEAM_APPROVALS_RESOURCE_URI)
              .catch(() => []);
            const firstText = appContents.find((c) => typeof c.text === "string")?.text;
            if (typeof firstText === "string") {
              approvalsRaw = firstText;
            }
          }
          if (approvalsRaw !== null) {
            approvals = parsePendingApprovalsOutput(approvalsRaw);
          } else if (srv.approvalsToolName) {
            const appRes = await apiRef.executeTool(
              srv.approvalsToolName,
              { status: "pending", limit: 20 },
              AbortSignal.timeout(10_000),
            );
            if (!appRes.isError) {
              approvals = parsePendingApprovalsOutput(appRes.content);
            }
          }
          latestApprovalsByServer.set(srv.serverName, approvals);

          const notifId = `ateam-inbox:${srv.serverName}`;
          if (items.length === 0 && approvals.length === 0) {
            apiRef.dismissNotification(notifId);
          }

          // Deduplicate against previously notified IDs and prune acknowledged IDs
          const seenDeliveries = seenDeliveryIdsByServer.get(srv.serverName) ?? new Set<string>();
          const currentDeliveryIds = new Set(items.map((i) => i.deliveryId));
          for (const oldId of [...seenDeliveries]) {
            if (!currentDeliveryIds.has(oldId)) {
              seenDeliveries.delete(oldId);
            }
          }
          const newMessages = items.filter((i) => !seenDeliveries.has(i.deliveryId));
          for (const m of newMessages) {
            seenDeliveries.add(m.deliveryId);
          }
          seenDeliveryIdsByServer.set(srv.serverName, seenDeliveries);

          const seenApprovals = seenApprovalIdsByServer.get(srv.serverName) ?? new Set<string>();
          const currentApprovalIds = new Set(approvals.map((a) => a.id));
          for (const oldId of [...seenApprovals]) {
            if (!currentApprovalIds.has(oldId)) {
              seenApprovals.delete(oldId);
            }
          }
          const newApprovals = approvals.filter((a) => !seenApprovals.has(a.id));
          for (const a of newApprovals) {
            seenApprovals.add(a.id);
          }
          seenApprovalIdsByServer.set(srv.serverName, seenApprovals);

          if (notifyOnNew && (newMessages.length > 0 || newApprovals.length > 0)) {
            const previewEnParts: string[] = [];
            const previewZhParts: string[] = [];
            if (newMessages.length > 0) {
              const first = newMessages[0];
              const firstFrom = first?.sender ? `${first.sender}: ` : "";
              const firstPreview = first ? clipPreview(first.content, 90) : "";
              previewEnParts.push(
                `${newMessages.length} new message(s)${firstPreview ? ` — ${firstFrom}${firstPreview}` : ""}`,
              );
              previewZhParts.push(
                `收到 ${newMessages.length} 条新消息${firstPreview ? ` — ${firstFrom}${firstPreview}` : ""}`,
              );
            }
            if (newApprovals.length > 0) {
              previewEnParts.push(`${newApprovals.length} pending approval(s)`);
              previewZhParts.push(`${newApprovals.length} 条待审批`);
            }

            // Single source of truth: the manual "Handle Now" button and the deferred
            // auto-prompt resolver must never drift apart.
            const consumePrompt = buildConsumePrompt(srv) ?? "";

            apiRef.notify({
              id: notifId,
              level: newApprovals.length > 0 ? "warning" : "info",
              title: srv.serverName,
              message: `[${srv.serverName}] ${previewEnParts.join(" · ")}`,
              messageI18n: { zh: `[${srv.serverName}] ${previewZhParts.join(" · ")}` },
              actions: autoConsume
                ? undefined
                : [
                    {
                      id: "check",
                      label: "Open Panel",
                      labelI18n: { zh: "打开面板" },
                      kind: "open_panel",
                      payload: "ateam-inbox",
                      variant: "secondary",
                    },
                    {
                      id: "handle",
                      label: "Handle Now",
                      labelI18n: { zh: "立即处理" },
                      kind: "prompt",
                      payload: consumePrompt,
                      variant: "primary",
                    },
                  ],
              autoPromptRef: autoConsume ? `${PLUGIN_NAME}:${srv.serverName}` : undefined,
              desktopNotify: true,
            });
          }
        }

        syncStatusAndPanel();

        return {
          servers: servers.length,
          totalMessages: [...latestItemsByServer.values()].reduce((s, l) => s + l.length, 0),
          totalApprovals: [...latestApprovalsByServer.values()].reduce((s, l) => s + l.length, 0),
        };
      } finally {
        polling = false;
        activePollPromise = null;
        if (recheckAfterPoll) {
          recheckAfterPoll = false;
          void pollOnce(false).catch(() => {});
        }
      }
    })();

    activePollPromise = run;
    return await run;
  };

  const stopPolling = () => {
    running = false;
    activeTimerIntervalMs = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const startPolling = () => {
    stopPolling();
    running = true;
    rescheduleTimerIfNeeded();
    if (discoverServers().length > 0) {
      void ensurePushSubscriptions()
        .then(() => pollOnce(true))
        .catch(() => {});
    }
  };

  return {
    name: PLUGIN_NAME,
    version: "1.0.0",
    description:
      "Proactively polls connected ATeam MCP inboxes in FIFO order, pushes generic plugin notifications/status pills, and supports configurable poll interval and auto-consumption.",

    setup(api: PluginAPI, config: AgentConfig) {
      apiRef = api;
      if (options.settingsPath === undefined) {
        settingsFilePath = join(resolveHomeDir(config.homeDir), "ateam-inbox-settings.json");
      }
      const saved = loadPersistedSettings(settingsFilePath);
      if (saved) {
        if (options.pollIntervalMs === undefined && typeof saved.pollIntervalMs === "number") {
          pollIntervalMs = clampPollIntervalMs(saved.pollIntervalMs);
        }
        if (options.autoConsume === undefined && typeof saved.autoConsume === "boolean") {
          autoConsume = saved.autoConsume;
        }
      }
      if (saved?.running === false) {
        stopPolling();
        syncStatusAndPanel();
        // Keep native MCP push subscriptions active even when periodic polling is disabled!
        if (discoverServers().length > 0) {
          void ensurePushSubscriptions()
            .then((subscribed) => {
              if (subscribed) return pollOnce(true);
              return undefined;
            })
            .catch(() => {});
        }
      } else {
        startPolling();
      }

      unsubscribeMcp = api.onMcpStatusChange(() => {
        rescheduleTimerIfNeeded();
        syncStatusAndPanel();
        if (discoverServers().length > 0) {
          void ensurePushSubscriptions()
            .then((subscribed) => {
              if (running || subscribed) return pollOnce(true);
              return undefined;
            })
            .catch(() => {});
        }
      });

      unsubscribeMcpNotification = api.onMcpNotification((ev) => {
        const isResourceUpdated = ev.method === "notifications/resources/updated";
        const isCustomEvent = ev.method === "notifications/ateam/event";
        if (!isResourceUpdated && !isCustomEvent) return;
        if (isResourceUpdated) {
          const uri = typeof ev.params?.uri === "string" ? ev.params.uri : "";
          if (uri !== ATEAM_INBOX_RESOURCE_URI && uri !== ATEAM_APPROVALS_RESOURCE_URI) {
            return;
          }
        }
        // Coalesce burst push events within a fixed window (default 350ms) into one FIFO sync
        // without resetting the timer on every event so continuous traffic can never starve sync.
        if (pushCoalesceMs <= 0) {
          void pollOnce(true, { scheduleIfBusy: true }).catch(() => {});
          return;
        }
        if (!pushDebounceTimer) {
          pushDebounceTimer = setTimeout(() => {
            pushDebounceTimer = null;
            void pollOnce(true, { scheduleIfBusy: true }).catch(() => {});
          }, pushCoalesceMs);
          pushDebounceTimer.unref?.();
        }
      });

      api.registerHooks({
        onContextBuild(ctx) {
          const activePushServers = discoverServers()
            .filter((s) => isServerPushActive(s.serverName))
            .map((s) => s.serverName);
          const pushHint =
            activePushServers.length > 0
              ? `MCP real-time push is active (${activePushServers.join(", ")}). New replies arrive automatically — do NOT loop or sleep calling \`poll_inbox\` to wait for teammate responses; finish your turn normally.`
              : null;

          // Collect latest user message text to avoid duplicating inline consume prompts
          let latestUserText = "";
          for (let i = ctx.messages.length - 1; i >= 0; i--) {
            const msg = ctx.messages[i];
            if (msg?.role === "user") {
              latestUserText = msg.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n");
              break;
            }
          }

          const lines: string[] = [];
          const allDeliveryIds: string[] = [];
          for (const [serverName, items] of latestItemsByServer.entries()) {
            const approvals = latestApprovalsByServer.get(serverName) ?? [];
            if (items.length === 0 && approvals.length === 0) continue;
            lines.push(
              `Server \`${serverName}\` (${items.length} unconsumed message(s), ${approvals.length} pending approval(s), FIFO order):`,
            );
            for (const [idx, item] of items.slice(0, 6).entries()) {
              allDeliveryIds.push(item.deliveryId);
              const seqTag = typeof item.seq === "number" ? `#${item.seq}` : `#${idx + 1}`;
              const from = item.sender ? ` from ${item.sender}` : "";
              const topic = item.topic ? ` [${item.topic}]` : "";
              lines.push(
                `${idx + 1}. (${seqTag}) delivery_id=${item.deliveryId}${from}${topic}: ${clipPreview(item.content, 160)}`,
              );
            }
            for (const app of approvals.slice(0, 4)) {
              lines.push(
                `- [Approval ${app.id}] ${app.sender ? `${app.sender}: ` : ""}${clipPreview(app.summary, 140)}`,
              );
            }
          }

          // If the user's current turn IS already an inline ATeam consume/handle prompt covering
          // these deliveries, don't duplicate the same summary in <system-reminder>.
          const promptAlreadyInlined =
            latestUserText.startsWith("[ATeam Inbox:") &&
            allDeliveryIds.length > 0 &&
            allDeliveryIds.every((id) => latestUserText.includes(id));

          if (lines.length > 0 && !promptAlreadyInlined) {
            const header = autoConsume
              ? "# Pending ATeam MCP Inbox Messages\n\nUnconsumed ATeam collaboration items are pending (live-synced). Process them strictly in FIFO order (1 -> N) and acknowledge each handled delivery with `ack_message`."
              : "# Pending ATeam MCP Inbox Messages (FYI — Manual Mode)\n\nUnread ATeam collaboration items are waiting in the inbox. Do NOT interrupt the user's unrelated task unless they ask about ATeam (mention briefly only if relevant). If asked to handle them, process in strict FIFO order (1 -> N) and acknowledge each delivery with `ack_message`.";
            const text = pushHint
              ? `${header}\n${pushHint}\n\n${lines.join("\n")}`
              : `${header}\n\n${lines.join("\n")}`;
            return [
              {
                text,
                // Must stay non-cacheable: placed at the tail of the latest user turn so
                // dynamic inbox updates NEVER invalidate the top-level KV prompt prefix cache.
                cacheable: false,
              },
            ];
          }

          // When inbox is empty (or already inlined), only inject the 1-line anti-polling push
          // reminder if this conversation recently interacted with an ATeam MCP server.
          if (pushHint && !promptAlreadyInlined) {
            const ateamPrefixes = activePushServers.map((s) => `mcp__${s}__`);
            const recentTouchedATeam = ctx.messages.slice(-12).some((msg) =>
              msg.content.some((block) => {
                if (block.type === "tool_call") {
                  return ateamPrefixes.some((p) => block.name.startsWith(p));
                }
                if (block.type === "tool_result") {
                  return ateamPrefixes.some((p) => block.toolName.startsWith(p));
                }
                return false;
              }),
            );
            if (recentTouchedATeam) {
              return [{ text: pushHint, cacheable: false }];
            }
          }

          return undefined;
        },
        afterToolCall(req, result) {
          if (!result.isError) {
            handleToolCallSettled(req.toolName, req.args);
          }
          return undefined;
        },
      });

      /**
       * Deferred auto-prompt: rebuild the consume prompt from live state at injection time.
       * Returns null when everything has already been acknowledged, so a queued tick becomes
       * a no-op instead of replaying a stale delivery list.
       */
      api.registerAutoPromptResolver(async (ref: string) => {
        const separator = ref.indexOf(":");
        const serverName = separator === -1 ? "" : ref.slice(separator + 1);
        if (!serverName || !autoConsume || (!running && !isServerPushActive(serverName))) {
          return null;
        }
        const srv = discoverServers().find((s) => s.serverName === serverName);
        if (!srv) return null;
        // Refresh before deciding: wait for any in-flight poll so we check live server truth.
        await pollOnce(false, { waitIfBusy: true }).catch(() => {});
        return buildConsumePrompt(srv);
      });

      api.registerCommand({
        name: "ateam",
        description:
          "Inspect or control proactive ATeam MCP inbox polling, notifications, and auto-consume",
        descriptionI18n: {
          zh: "查看或控制 ATeam MCP 主动消息轮询、提醒与自动消费",
        },
        usage: "[status | check | start | stop | interval <sec> | auto <on|off>]",
        async execute({ controller, args, print }) {
          const locale = controller.getLocale();
          const parts = args.trim().split(/\s+/).filter(Boolean);
          const sub = (parts[0] ?? "status").toLowerCase();

          if (sub === "start") {
            startPolling();
            persistCurrentSettings();
            syncStatusAndPanel();
            print(
              pickText(
                locale,
                `ATeam inbox polling started (every ${Math.round(pollIntervalMs / 1000)}s).`,
                `已开启 ATeam 消息主动轮询（每 ${Math.round(pollIntervalMs / 1000)} 秒）。`,
              ),
            );
            return;
          }

          if (sub === "stop") {
            stopPolling();
            persistCurrentSettings();
            syncStatusAndPanel();
            print(pickText(locale, "ATeam inbox polling paused.", "已暂停 ATeam 消息主动轮询。"));
            return;
          }

          if (sub === "interval") {
            const sec = Number(parts[1]);
            if (!Number.isFinite(sec) || sec < 3 || sec > 3600) {
              print(
                pickText(
                  locale,
                  "Usage: /ateam interval <seconds> (3..3600)",
                  "用法：/ateam interval <秒数>（3..3600）",
                ),
              );
              return;
            }
            pollIntervalMs = clampPollIntervalMs(sec * 1000);
            if (running) startPolling();
            persistCurrentSettings();
            syncStatusAndPanel();
            print(
              pickText(
                locale,
                `ATeam poll interval set to ${Math.round(sec)}s.`,
                `ATeam 轮询间隔已设为 ${Math.round(sec)} 秒。`,
              ),
            );
            return;
          }

          if (sub === "auto") {
            const mode = parts[1]?.toLowerCase();
            if (mode === "on" || mode === "true" || mode === "1") {
              autoConsume = true;
            } else if (mode === "off" || mode === "false" || mode === "0") {
              autoConsume = false;
            } else {
              autoConsume = !autoConsume;
            }
            persistCurrentSettings();
            syncStatusAndPanel();
            print(
              pickText(
                locale,
                `ATeam auto-consume when idle: ${autoConsume ? "ON" : "OFF"}.`,
                `ATeam 空闲自动消费模式：${autoConsume ? "已开启" : "已关闭"}。`,
              ),
            );
            return;
          }

          if (sub === "check" || sub === "poll" || sub === "inbox") {
            const res = await pollOnce(false);
            if (res.servers === 0) {
              print(
                pickText(
                  locale,
                  "No connected ATeam MCP server exposing `poll_inbox` was found.",
                  "未检测到包含 `poll_inbox` 工具的已连接 ATeam MCP 服务。",
                ),
              );
              return;
            }
            if (res.totalMessages === 0 && res.totalApprovals === 0) {
              print(
                pickText(
                  locale,
                  `Checked ${res.servers} ATeam server(s): inbox is empty.`,
                  `已检查 ${res.servers} 个 ATeam 服务：暂无未消费消息或待审批项。`,
                ),
              );
              return;
            }
            const out: string[] = [];
            for (const [serverName, items] of latestItemsByServer.entries()) {
              if (items.length > 0) {
                out.push(
                  pickText(
                    locale,
                    `[${serverName}] ${items.length} unconsumed message(s):`,
                    `[${serverName}] ${items.length} 条未消费消息：`,
                  ),
                );
                for (const item of items) {
                  const from = item.sender ? `${item.sender}` : "unknown";
                  const topic = item.topic ? ` (${item.topic})` : "";
                  out.push(
                    `  - [${item.deliveryId}] ${from}${topic}: ${clipPreview(item.content, 160)}`,
                  );
                }
              }
              const apps = latestApprovalsByServer.get(serverName) ?? [];
              if (apps.length > 0) {
                out.push(
                  pickText(
                    locale,
                    `[${serverName}] ${apps.length} pending approval(s):`,
                    `[${serverName}] ${apps.length} 条待审批：`,
                  ),
                );
                for (const app of apps) {
                  out.push(`  - [${app.id}] ${clipPreview(app.summary, 140)}`);
                }
              }
            }
            print(out.join("\n"));
            return;
          }

          // status
          const servers = discoverServers();
          const formatServerTag = (serverName: string): string => {
            const st = findMcpStatus(serverName);
            const parts: string[] = [];
            if (st?.protocolVersion) parts.push(st.protocolVersion);
            if (isServerPushActive(serverName)) {
              parts.push(st?.protocolEra === "modern" ? "subscriptions/listen" : "SSE push");
            }
            return parts.length > 0 ? `${serverName} [${parts.join(", ")}]` : serverName;
          };
          const pushCount = servers.filter((s) => isServerPushActive(s.serverName)).length;
          const totalMsg = [...latestItemsByServer.values()].reduce((s, l) => s + l.length, 0);
          const totalApp = [...latestApprovalsByServer.values()].reduce((s, l) => s + l.length, 0);
          const modeEn =
            pushCount > 0
              ? running
                ? `Live Push (${pushCount}/${servers.length} server(s), safety sync ${Math.round(computeEffectivePollIntervalMs() / 1000)}s)`
                : `Live Push (${pushCount}/${servers.length} server(s), polling off)`
              : running
                ? `Polling (interval: ${Math.round(pollIntervalMs / 1000)}s)`
                : "Paused";
          const modeZh =
            pushCount > 0
              ? running
                ? `原生推送（${pushCount}/${servers.length} 个服务已订阅，兜底同步 ${Math.round(computeEffectivePollIntervalMs() / 1000)} 秒）`
                : `纯原生推送（${pushCount}/${servers.length} 个服务已订阅，已关闭定时轮询）`
              : running
                ? `定时轮询（间隔 ${Math.round(pollIntervalMs / 1000)} 秒）`
                : "已暂停";
          print(
            pickText(
              locale,
              [
                `ATeam Inbox Plugin: ${running ? "running" : "paused"} · ${modeEn} · auto-consume: ${autoConsume ? "ON" : "OFF"}`,
                `Detected servers: ${servers.length > 0 ? servers.map((s) => formatServerTag(s.serverName)).join(", ") : "(none)"}`,
                `Unconsumed messages: ${totalMsg} · Pending approvals: ${totalApp}`,
                ...(lastPollAt ? [`Last check: ${lastPollAt}`] : []),
              ].join("\n"),
              [
                `ATeam 消息插件：${running ? "运行中" : "已暂停"} · ${modeZh} · 空闲自动消费：${autoConsume ? "开启" : "关闭"}`,
                `已识别服务：${servers.length > 0 ? servers.map((s) => formatServerTag(s.serverName)).join("、") : "（无）"}`,
                `未消费消息：${totalMsg} 条 · 待审批：${totalApp} 条`,
                ...(lastPollAt ? [`上次检查：${lastPollAt}`] : []),
              ].join("\n"),
            ),
          );
        },
      });
    },

    async teardown() {
      stopPolling();
      if (pushDebounceTimer) {
        clearTimeout(pushDebounceTimer);
        pushDebounceTimer = null;
      }
      unsubscribeMcp?.();
      unsubscribeMcp = null;
      unsubscribeMcpNotification?.();
      unsubscribeMcpNotification = null;
      const unsubCalls: Array<Promise<void>> = [];
      for (const unsubs of pushSubscriptions.values()) {
        for (const fn of unsubs) {
          unsubCalls.push(fn().catch(() => {}));
        }
      }
      pushSubscriptions.clear();
      hasInboxResource.clear();
      hasApprovalsResource.clear();
      await Promise.allSettled(unsubCalls);
      apiRef?.removeStatusItem("ateam-inbox");
      apiRef?.removePanel("ateam-inbox");
      apiRef = null;
    },
  };
}
