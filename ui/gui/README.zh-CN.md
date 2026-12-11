# acode GUI 与插件界面扩展开发指南

[English](./README.md) | 简体中文

`ui/gui` 是 acode 的 React + Vite 网页/桌面工作台，原生支持**声明式插件 UI 扩展协议**——插件无需修改 GUI 前端源码，即可接入顶部状态胶囊、可交互消息提示条、左侧栏底部停靠面板、右侧栏检查器页签或弹窗面板。

---

## 整体架构

插件只需调用通用 `PluginAPI`（定义见 `src/plugins/types.ts`），即可驱动 GUI 渲染与双向交互：

```text
插件（内置 / 外部 ESM 插件）
  │  api.notify / api.setStatusItem / api.registerPanel / api.registerCommand / api.registerHooks
  ▼
PluginHost (src/plugins/host.ts)
  │  统一维护通知/状态/面板状态 + 事件订阅 + onAction RPC 分发
  ▼
GuiServer (src/ui/gui/server.ts)
  │  GET /api/state  ·  GET /api/events (SSE)  ·  POST /api/plugin-panels/:id/action
  ▼
React GUI (ui/gui/src/)
  ├─ 顶栏状态胶囊                 (App.tsx)
  ├─ 底部悬浮通知条（带操作按钮）  (App.tsx)
  ├─ 左侧栏底部可折叠插件停靠区    (Sidebar.tsx   → placement: "sidebar")
  ├─ 右侧栏检查器插件页签          (Inspector.tsx → placement: "inspector")
  └─ 居中模态弹窗面板              (App.tsx       → placement: "modal")
```

整个链路完全通用，不需要在 `RuntimeContainer`、`GuiServer` 或 React 组件中写任何针对具体插件的硬编码逻辑。

---

## 核心扩展能力（`PluginAPI`）

### 1. 声明式消息通知（`api.notify` / `api.dismissNotification`）

在输入框上方弹出带操作按钮的通知条（宽度与输入框对齐），支持多语言、系统桌面通知，以及空闲时自动触发提示词。使用相同 `id` 重复调用会原地更新该条通知。

```ts
api.notify({
  id: "my-plugin:alert",
  level: "info", // "info" | "success" | "warning" | "error"
  title: "Build Watcher",
  titleI18n: { zh: "构建监听" },
  message: "2 new items require attention",
  messageI18n: { zh: "有 2 条新事件待处理" },
  desktopNotify: true, // 窗口隐藏时弹出原生桌面通知
  autoPrompt: undefined, // 可选：会话空闲时自动发送的提示词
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
      payload: "请检查并处理这 2 条待处理事件。",
      variant: "primary",
    },
  ],
});

// 处理完成后消除通知：
api.dismissNotification("my-plugin:alert");
```

### 2. 顶部状态胶囊（`api.setStatusItem` / `api.removeStatusItem`）

在顶部标题栏右侧展示紧凑的状态胶囊（如未读数、连接状态等），支持点击触发打开面板、执行斜杠命令或发送提示词。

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

### 3. 声明式面板与沙箱 iframe（`api.registerPanel` / `api.removePanel`）

支持注册持久化扩展面板，并提供三种展示位置（`placement`）：

| `placement`            | GUI 展示位置                                 | 适用场景                                        |
| ---------------------- | -------------------------------------------- | ----------------------------------------------- |
| `"sidebar"` _（默认）_ | 左侧栏底部可折叠、可拖拽调整高度的插件停靠区 | 收件箱、实时消息流、后台状态监控、紧凑仪表盘    |
| `"inspector"`          | 右侧检查器顶部单行页签                       | 需要较宽视口的列表、详情视图、代码/数据辅助工具 |
| `"modal"`              | 居中模态弹窗（通过 `open_panel` 动作打开）   | 复杂表单、大尺寸预览、低频配置界面              |

面板内容支持两种渲染方式：

- **原生 Markdown**（`markdown: "## 概览\n..."`）：直接复用 acode 内置 Markdown 渲染器。
- **自定义 HTML**（`html: "<style>...</style><div>...</div><script>...</script>"`）：在隔离的 `<iframe sandbox="allow-scripts">`（opaque origin）中渲染，并可搭配结构化 `data` 字段；只要 `html` 模板保持不变，更新 `data` 会通过 `postMessage` 热推送到 iframe，**不会重载 iframe**。

```ts
api.registerPanel({
  id: "my-panel",
  title: "My Dashboard",
  titleI18n: { zh: "我的面板" },
  placement: "sidebar", // 默认即为 "sidebar"
  badge: "2",
  html: `
    <div style="padding: 10px;">
      <button id="refresh">刷新</button>
      <button id="ask">让智能体处理</button>
    </div>
    <script>
      document.getElementById("refresh").addEventListener("click", () => {
        window.acodePanel.invoke("refresh", { force: true });
      });
      document.getElementById("ask").addEventListener("click", () => {
        window.acodePanel.sendPrompt("请总结当前面板中的最新状态。");
      });
    </script>
  `,
  onAction: async ({ action, payload }) => {
    if (action === "refresh") {
      // 执行后端逻辑后，重新调用 api.registerPanel(...) 即可推送最新 HTML
      return { refreshed: true, force: Boolean(payload?.force) };
    }
    throw new Error(`Unknown action: ${action}`);
  },
});
```

### 4. 沙箱 iframe 通信桥（`window.acodePanel`）与主题实时同步

宿主会自动向 `sandbox="allow-scripts"` iframe 注入 `window.acodePanel` 通信桥，并在用户切换**亮色 / 暗色 / 跟随系统**主题时，通过 `postMessage` **热更新 CSS 变量而不刷新 iframe**：

| 方法                                         | 说明                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `window.acodePanel.sendPrompt(text)`         | 向当前活动会话发送提示词（会话运行中时忽略）。                                                                           |
| `window.acodePanel.runCommand(command)`      | 执行已注册的斜杠命令（需以 `/` 开头，例如 `"/ateam check"`）。                                                           |
| `window.acodePanel.invoke(action, payload?)` | 调用 `POST /api/plugin-panels/:id/action`，返回 Promise（对应插件 `onAction` 的返回值或错误），成功后自动刷新 GUI 状态。 |
| `window.acodePanel.onData(listener)`         | 订阅宿主通过 `acode:panel-data` 热推送的结构化 `panel.data`（无需重载 iframe），返回取消订阅函数并自动回放最新数据。   |
| `window.acodePanel.getData()`                | 同步获取当前 iframe 收到的最新 `panel.data`。                                                                            |

**安全隔离机制：**

- iframe 仅开启 `sandbox="allow-scripts"`，**不开启** `allow-same-origin`，脚本运行在独立 opaque origin 中，无法读取宿主 Cookie、`localStorage` 或访问宿主 DOM。
- 宿主监听 `message` 时严格校验 `ev.source === iframe.contentWindow` 与 `data.panelId === panel.id`。

**自动注入并实时同步的主题 CSS 变量：**

- `html[data-theme="light" | "dark"]` 以及 `:root { color-scheme: light | dark; }`
- 背景色：`--bg-canvas`、`--bg-surface`、`--bg-sidebar`、`--bg-subtle`、`--bg-hover`
- 文字色：`--text-primary`、`--text-secondary`、`--text-muted`
- 边框与阴影：`--border-hairline`、`--border-subtle`、`--border-strong`、`--shadow-sm`
- 语义色：`--accent`、`--accent-ink`、`--accent-soft`、`--success`、`--success-soft`、`--warning`、`--warning-soft`、`--danger`、`--danger-soft`

编写自定义 HTML 面板时请优先使用上述 CSS 变量，避免写死色值，即可自动跟随亮色与暗色主题切换。

### 5. 后台插件访问 MCP 与工具

插件可以直接发现、调用 MCP 工具并监控连接状态：

- `api.listTools()`：枚举所有已注册的内置工具、插件工具与 MCP 工具（命名格式 `mcp__<server>__<tool>`）。
- `api.executeTool(name, args, signal?)`：直接调用任意已注册工具（如后台轮询 MCP 接口）。
- `api.listMcpStatus()`：读取所有 MCP 服务当前连接状态（包含 `supportsResourceSubscribe` 能力标识）。
- `api.checkMcpConnection(serverName?, { autoReconnect })`：主动探活并按需触发 MCP 自动重连。
- `api.onMcpStatusChange(listener)`：订阅 MCP 连接/断联/重连状态变更。
- `api.onMcpNotification(listener)`：订阅 MCP 服务端通过 Streamable HTTP SSE 主动推送的通知（如 `notifications/resources/updated`）。
- `api.listMcpResources(serverName)` / `api.readMcpResource(serverName, uri)`：列举并读取 MCP 服务端暴露的资源。
- `api.subscribeMcpResource(serverName, uri)`：订阅指定 MCP 资源的变更通知（`resources/subscribe`），断线重连后会自动恢复订阅；返回异步取消订阅函数。
- `api.registerHooks({ onContextBuild, ... })`：向模型注入上下文（动态内容请标记 `cacheable: false`，Provider 会将其放到最新 `user` 消息尾部，避免破坏前缀 KV 缓存）。

---

## 加载外部插件

1. 创建一个导出默认 `AgentPlugin`（或工厂函数 `() => AgentPlugin`）的 ESM 文件：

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
            <span>计数：<strong>${count}</strong></span>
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

2. 在 `~/.acode/config.json`（或项目内 `.acode/config.json`）的 `plugins` 数组中注册该路径：

```json
{
  "plugins": ["./plugins/hello-panel.mjs"]
}
```

完整内置实践可参考完全基于通用 `PluginAPI` 实现的 [`src/plugins/ateam-inbox/index.ts`](../../src/plugins/ateam-inbox/index.ts)。

---

## HTTP / SSE 协议参考

如需对接自定义前端，可直接消费 `src/ui/gui/server.ts` 暴露的接口：

- `GET /api/state`：快照中包含 `pluginNotifications`、`pluginStatusItems`、`pluginPanels`、`pendingQuestions`。
- `GET /api/events`（SSE）：
  - `plugin_notification`：`{ type: "upsert", notification }` 或 `{ type: "dismiss", id }`
  - `state_changed`：当状态胶囊、面板内容或面板动作更新状态时推送
  - `question_required` / `question_resolved`：`ask_question` 工具调用正在等待（或已收到）用户回答
- `DELETE /api/plugin-notifications/:id`：关闭指定通知。
- `POST /api/plugin-panels/:id/action`：触发指定面板的 `onAction({ action, payload })`，请求体为 `{ "action": "...", "payload": { ... } }`。
- `POST /api/questions/:id`：回答待处理的 `ask_question` 提问，请求体为 `{ "selected": ["<选项值>"], "text": "<自定义回答>" }` 或 `{ "cancelled": true }`。

---

## GUI 开发常用命令

在仓库根目录执行：

```bash
# 启动 GUI 开发服务器（Vite HMR）
pnpm dev:gui

# 后端与 GUI 全量类型检查
pnpm typecheck

# 仅构建 GUI 静态产物到 dist/ui/gui/public/
pnpm build:gui

# 全量构建（后端 + 桌面端后端 bundle + GUI）
pnpm build
```
