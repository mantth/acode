# acode GUI & Plugin UI Extensions

English | [简体中文](./README.zh-CN.md)

The acode GUI (`ui/gui`) is a React + Vite web/desktop workbench that renders both built-in workspaces/sessions and **declarative plugin UI extensions** without requiring changes to GUI source code.

---

## Architecture Overview

Plugins extend the GUI purely through the generic `PluginAPI` (`src/plugins/types.ts`):

```text
Plugin (ESM / Built-in)
  │  api.notify / api.setStatusItem / api.registerPanel / api.registerCommand / api.registerHooks
  ▼
PluginHost (src/plugins/host.ts)
  │  in-memory state + subscriptions + onAction RPC dispatch
  ▼
GuiServer (src/ui/gui/server.ts)
  │  GET /api/state  ·  GET /api/events (SSE)  ·  POST /api/plugin-panels/:id/action
  ▼
React GUI (ui/gui/src/)
  ├─ Topbar status pills            (App.tsx)
  ├─ Actionable toast stack         (App.tsx)
  ├─ Sidebar bottom plugin dock     (Sidebar.tsx  → placement: "sidebar")
  ├─ Inspector plugin tab           (Inspector.tsx → placement: "inspector")
  └─ Modal plugin dialog            (App.tsx      → placement: "modal")
```

No plugin-specific plumbing is needed in `RuntimeContainer`, `GuiServer`, or React components.

---

## GUI Extension Primitives (`PluginAPI`)

### 1. Declarative Notifications (`api.notify` / `api.dismissNotification`)

Push toast notifications above the composer with localized text, action buttons, optional desktop notifications, and optional auto-prompts when idle. Re-sending the same `id` updates the toast in place.

```ts
api.notify({
  id: "my-plugin:alert",
  level: "info", // "info" | "success" | "warning" | "error"
  title: "Build Watcher",
  titleI18n: { zh: "构建监听" },
  message: "2 new items require attention",
  messageI18n: { zh: "有 2 条新事件待处理" },
  desktopNotify: true, // Native OS notification when window is hidden
  autoPrompt: undefined, // Optional prompt auto-sent when session is idle
  actions: [
    {
      id: "open",
      label: "Open Panel",
      labelI18n: { zh: "打开面板" },
      kind: "open_panel", // "prompt" | "command" | "open_panel" | "dismiss"
      payload: "my-panel",
      variant: "secondary", // "primary" | "secondary" | "danger"
    },
    {
      id: "run",
      label: "Handle Now",
      labelI18n: { zh: "立即处理" },
      kind: "prompt",
      payload: "Inspect and handle the 2 pending items.",
      variant: "primary",
    },
  ],
});

// Later, when resolved:
api.dismissNotification("my-plugin:alert");
```

### 2. Topbar Status Pills (`api.setStatusItem` / `api.removeStatusItem`)

Display a compact status pill in the top header bar (e.g., unread counter or connection state).

```ts
api.setStatusItem({
  id: "my-plugin:status",
  label: "Watcher 2",
  labelI18n: { zh: "监听 2" },
  tooltip: "2 pending events — click to open panel",
  tooltipI18n: { zh: "2 条待处理事件 — 点击打开面板" },
  tone: "accent", // "neutral" | "accent" | "success" | "warning" | "danger"
  action: {
    kind: "open_panel", // "prompt" | "command" | "open_panel"
    payload: "my-panel",
  },
});

api.removeStatusItem("my-plugin:status");
```

### 3. Declarative Panels & Sandboxed HTML Iframes (`api.registerPanel` / `api.removePanel`)

Register a persistent UI panel rendered in one of three placements:

| `placement`             | Location in GUI                                                          | Best For                                                     |
| ----------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `"sidebar"` _(default)_ | Collapsible, vertically resizable dock at the bottom of the left sidebar | Inboxes, live feeds, background monitors, compact dashboards |
| `"inspector"`           | Tab in the right Inspector pane                                          | Wide detail views, code/data tables, companion inspectors    |
| `"modal"`               | Centered modal dialog (opened via `open_panel` action)                   | Rich forms, previews, infrequent configuration UIs           |

A panel can render either:

- **Native Markdown** (`markdown: "## Summary\n..."`) using acode's built-in Markdown renderer, or
- **Custom HTML** (`html: "<style>...</style><div>...</div><script>...</script>"`) inside an isolated `<iframe sandbox="allow-scripts">` (opaque origin), optionally paired with a structured `data` payload that hot-pushes updates via `postMessage` **without reloading the iframe** as long as `html` stays constant.

```ts
api.registerPanel({
  id: "my-panel",
  title: "My Dashboard",
  titleI18n: { zh: "我的面板" },
  placement: "sidebar", // default: "sidebar"
  badge: "2",
  html: `
    <div style="padding: 10px;">
      <button id="refresh">Refresh</button>
      <button id="ask">Ask Agent</button>
    </div>
    <script>
      document.getElementById("refresh").addEventListener("click", () => {
        window.acodePanel.invoke("refresh", { force: true });
      });
      document.getElementById("ask").addEventListener("click", () => {
        window.acodePanel.sendPrompt("Summarize the latest status.");
      });
    </script>
  `,
  onAction: async ({ action, payload }) => {
    if (action === "refresh") {
      // Perform server-side work, call api.registerPanel(...) to push updated HTML
      return { refreshed: true, force: Boolean(payload?.force) };
    }
    throw new Error(`Unknown action: ${action}`);
  },
});
```

### 4. Sandboxed Iframe Bridge (`window.acodePanel`) & Live Theme Sync

Inside an HTML panel's `sandbox="allow-scripts"` iframe, the host automatically injects `window.acodePanel` and synchronizes light/dark theme tokens in real time via `postMessage` (without reloading the iframe):

| API                                          | Description                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `window.acodePanel.sendPrompt(text)`         | Submits a user prompt to the active session (ignored while the agent is already running).                                                                    |
| `window.acodePanel.runCommand(command)`      | Executes a registered slash command (must start with `/`, e.g. `"/ateam check"`).                                                                            |
| `window.acodePanel.invoke(action, payload?)` | Calls `POST /api/plugin-panels/:id/action` and resolves/rejects with the plugin's `onAction` return value or error. Triggers a GUI state refresh on success. |
| `window.acodePanel.onData(listener)`         | Subscribes to structured `panel.data` hot-pushes (`acode:panel-data`) without reloading the iframe. Returns an unsubscribe function and replays latest data. |
| `window.acodePanel.getData()`                | Synchronously returns the latest `panel.data` payload received by the iframe.                                                                                |

**Security model:**

- The iframe uses `sandbox="allow-scripts"` **without** `allow-same-origin`, giving it an opaque origin so panel scripts cannot access host cookies, `localStorage`, or DOM.
- All host communication passes through explicit `postMessage` checks (`ev.source === iframe.contentWindow` and `data.panelId === panel.id`).

**Injected CSS theme variables (auto-updated on Light / Dark / System switch):**

- `html[data-theme="light" | "dark"]` and `:root { color-scheme: light | dark; }`
- Surfaces: `--bg-canvas`, `--bg-surface`, `--bg-sidebar`, `--bg-subtle`, `--bg-hover`
- Text: `--text-primary`, `--text-secondary`, `--text-muted`
- Borders & shadows: `--border-hairline`, `--border-subtle`, `--border-strong`, `--shadow-sm`
- Semantic accents: `--accent`, `--accent-ink`, `--accent-soft`, `--success`, `--success-soft`, `--warning`, `--warning-soft`, `--danger`, `--danger-soft`

Always use these CSS variables instead of hardcoded colors so your panel tracks light and dark themes seamlessly.

### 5. MCP & Tool Access for Background Plugins

Plugins can interact directly with bridged MCP tools and MCP connection health:

- `api.listTools()` — inspect all registered built-in, plugin, and MCP tools (`mcp__<server>__<tool>`).
- `api.executeTool(name, args, signal?)` — execute any registered tool directly (e.g., background polling).
- `api.listMcpStatus()` — read current MCP server connection statuses (including `supportsResourceSubscribe`).
- `api.checkMcpConnection(serverName?, { autoReconnect })` — probe and optionally auto-reconnect MCP servers.
- `api.onMcpStatusChange(listener)` — subscribe to connect/disconnect/reconnect updates.
- `api.onMcpNotification(listener)` — subscribe to server-initiated MCP notifications (e.g. `notifications/resources/updated` over Streamable HTTP SSE).
- `api.listMcpResources(serverName)` / `api.readMcpResource(serverName, uri)` — list and read MCP resources exposed by a connected server.
- `api.subscribeMcpResource(serverName, uri)` — subscribe to MCP resource update notifications (`resources/subscribe`), automatically restored across reconnects; returns an async unsubscribe handle.
- `api.registerHooks({ onContextBuild, ... })` — inject dynamic context (`cacheable: false` segments are attached to the latest user message to preserve KV prefix caching).

---

## Loading an External Plugin

1. Export a default `AgentPlugin` (or factory `() => AgentPlugin`) from an ESM `.js` / `.mjs` file:

```js
// ~/.acode/plugins/hello-panel.mjs
export default {
  name: "hello-panel",
  version: "1.0.0",
  setup(api) {
    let count = 0;

    const render = () => {
      api.setStatusItem({
        id: "hello-panel",
        label: `Hello ${count}`,
        tone: "accent",
        action: { kind: "open_panel", payload: "hello-panel" },
      });
      api.registerPanel({
        id: "hello-panel",
        title: "Hello Panel",
        titleI18n: { zh: "示例面板" },
        placement: "sidebar",
        badge: count > 0 ? String(count) : undefined,
        html: `
          <div style="padding: 10px; display: flex; gap: 8px; align-items: center;">
            <span>Count: <strong>${count}</strong></span>
            <button id="inc" style="cursor:pointer;">+1</button>
          </div>
          <script>
            document.getElementById("inc").addEventListener("click", () => {
              window.acodePanel.invoke("inc");
            });
          </script>
        `,
        onAction: ({ action }) => {
          if (action === "inc") {
            count += 1;
            render();
            return { count };
          }
          throw new Error("Unknown action");
        },
      });
    };

    render();
  },
};
```

2. Register the plugin path in `~/.acode/config.json` (or `<workspace>/.acode/config.json`):

```json
{
  "plugins": ["./plugins/hello-panel.mjs"]
}
```

For a full production reference built purely on `PluginAPI`, see [`src/plugins/ateam-inbox/index.ts`](../../src/plugins/ateam-inbox/index.ts).

---

## HTTP / SSE Protocol Reference

Custom frontends can consume the same endpoints served by `src/ui/gui/server.ts`:

- `GET /api/state` — includes `pluginNotifications`, `pluginStatusItems`, `pluginPanels`, and `pendingQuestions`.
- `GET /api/events` (SSE) — emits:
  - `plugin_notification`: `{ type: "upsert", notification }` or `{ type: "dismiss", id }`
  - `state_changed`: triggered when status items, panels, or panel actions update state
  - `question_required` / `question_resolved`: an `ask_question` tool call is waiting for (or has received) a user answer
- `DELETE /api/plugin-notifications/:id` — dismisses an active notification.
- `POST /api/plugin-panels/:id/action` — invokes a panel's `onAction({ action, payload })` handler with JSON body `{ "action": "...", "payload": { ... } }`.
- `POST /api/questions/:id` — answers a pending `ask_question` prompt with `{ "selected": ["<option value>"], "text": "<free-form answer>" }` or `{ "cancelled": true }`.

---

## GUI Development Commands

Run from the repository root:

```bash
# Start GUI dev server (Vite HMR)
pnpm dev:gui

# Type-check backend and GUI
pnpm typecheck

# Build GUI static assets into dist/ui/gui/public/
pnpm build:gui

# Full build (backend + desktop sidecar bundle + GUI)
pnpm build
```
