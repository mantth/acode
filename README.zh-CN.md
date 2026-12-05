<p align="center">
  <img src="./assets/logo.svg" alt="acode logo" width="84" height="84" />
</p>

<h1 align="center">acode</h1>

<p align="center">
  <strong>轻量编码智能体</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

一个采用单包模块化 TypeScript 架构构建的轻量编码智能体，设计灵感源自 **pi agent** 与 **Claude Code**。

## 核心特性

- **Pi 风格双层智能体循环**（`src/core/agent-loop.ts`）：
  - **外层循环（Outer Loop）**：处理用户轮次，并自动消费排队的后续输入（`>> <消息>`）。
  - **内层循环（Inner Loop）**：流式接收 LLM 输出，执行带输出保护与权限校验的工具调用，并支持**运行中实时纠偏**（`!steer <消息>` 或运行中直接输入），干净跳过剩余工具并立刻引导模型调整方向。
- **多提供商 LLM 适配层**（`src/llm/`）：
  - 基于原生 `fetch` + SSE 流式解析，零重型 SDK 依赖：
    - `openai-compat`：支持 OpenAI Chat Completions（`/v1/chat/completions`）及所有兼容服务（DeepSeek、OpenRouter、Ollama、vLLM、通义千问、Moonshot 等）。
    - `openai-responses`：支持 OpenAI Responses API（`/v1/responses`），流式解析 `output_text`、`reasoning_summary_text` 与工具调用项。
    - `anthropic`：原生 Messages API，支持 `thinking` 思考块与 `cache_control` 提示词缓存。
    - `gemini`：原生 `streamGenerateContent?alt=sse`，支持思考过程与函数调用。
- **运行时权限模式与工作区安全**（`src/core/tool-authorizer.ts`）：
  - 支持四种权限模式实时切换，切换时自动清理旧的会话级临时审批缓存，并同步生效于子智能体：
    - `default`（默认）：遵循配置文件策略，读/记忆自动放行，写/执行/网络/MCP 与工作区外访问弹窗确认。
    - `read-only`（只读）：仅允许工作区读取与只读命令，拒绝写入、变更命令、网络与 MCP。
    - `auto-edit`（自动编辑）：自动允许工作区内文件编辑与只读命令，变更命令、网络与 MCP 仍需询问。
    - `full-auto`（完全自动）：自动批准所有工具调用（等同于 `-y` / `--auto-approve`）。
  - 可通过 `--permission-mode <mode>`、`ACODE_PERMISSION_MODE`、`/mode <mode>`、TUI 中按 `Shift+Tab` 或 GUI 输入框下拉菜单切换。
- **插件体系与解耦的前端适配器**（`src/plugins/`、`src/ui/tui/`、`src/ui/gui/`）：
  - 插件可注册自定义工具、斜杠命令、生命周期钩子（`onContextBuild`、`beforeModelCall`、`afterModelCall`、`beforeToolCall`、`afterToolCall`）、LLM 提供商以及前端适配器。
  - 默认内置零 React 依赖的原生终端 **TUI 插件**（`default-tui`）与跨平台 **Web GUI 工作台**（支持浅色 / 深色 / 跟随系统主题），共用同一套 `AgentController` + `AgentEventBus` 契约。
- **中英文双语界面**（`src/i18n/`）：
  - TUI 与 GUI 完整支持英文 / 简体中文实时切换（斜杠命令名本体保持英文不变，仅翻译说明与界面文案）。
  - 可通过 `--lang zh`、`ACODE_LANG=zh`、配置文件 `"locale": "zh"`、`/lang zh` 或 GUI 顶栏 `EN | 中文` 按钮切换。
- **内置 MCP 协议支持**（`src/mcp/`）：
  - 本地 `stdio` MCP 服务。
  - 现代 **Streamable HTTP**（`streamable-http`，MCP 2025-03-26+），同时支持无状态与有状态（`Mcp-Session-Id`）服务。
  - 传统有状态 **HTTP + SSE**（`sse`，MCP 2024-11-05）。
  - `auto` 模式：优先尝试 Streamable HTTP，失败时自动回退至传统 SSE。
- **双引擎持久化存储（JSONL + SQLite）**（`src/storage/`）：
  - 每个会话保存追加写入的树状 JSONL 日志（作为唯一事实来源，支持分支、派生 `/fork` 与无损压缩 `/compact`）。
  - 基于 Node 22 内置 `node:sqlite`（WAL + FTS5）实现工作区/会话索引、全文消息检索、多层记忆存储与 Token 用量统计。
- **会话隔离、多层记忆与上下文管理**（`src/memory/`、`src/context/`）：
  - 严格的工作区与会话隔离（`workspaceId` + `sessionId` 分区，叠加路径边界与符号链接逃逸防护）。
  - L0 工作态 / L1 会话 / L2 工作区（`AGENTS.md` / `CLAUDE.md` + SQLite）/ L3 全局记忆，支持 FTS5 自动召回与 `memory_*` 工具。
  - 面向提示词缓存优化的上下文组装、超大工具输出自动截断并落盘至临时文件、支持自动与手动无损 `/compact`。
- **子智能体派生**（`src/core/subagent.ts`）：
  - 内置 `spawn_subagent`（单个委派）与 `spawn_subagents`（有界并发扇出）工具，以及 `/subagents` 查看命令。
  - 每个子智能体运行在独立的子会话（`sub_*`）中，拥有独立上下文窗口、临时目录、可选模型覆盖、基于角色的工具权限裁剪（如只读 `research` 与完整 `worker`）、最大嵌套深度保护与级联中止。

## 快速开始

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

配置 API Key（或复制 `.env.example`）后启动交互式 TUI：

```bash
export OPENAI_API_KEY="sk-..."
pnpm dev

# 自动初始化生成 config.json（默认 .acode/config.json，加 --global 生成 ~/.acode/config.json）
pnpm dev init
pnpm dev init --global --provider deepseek --lang zh

# 使用中文界面与指定权限模式启动
pnpm dev --lang zh --permission-mode auto-edit

# 使用 OpenAI 兼容提供商（如 DeepSeek / OpenRouter / Ollama）
pnpm dev --provider deepseek --model deepseek-chat
pnpm dev --provider openai-compat --base-url http://127.0.0.1:11434/v1 --model qwen2.5-coder:14b

# 单次无头打印模式
pnpm dev -p "总结当前仓库的目录结构与核心模块"

# 启动跨平台 Web GUI 工作台（支持浅色 / 深色 / 跟随系统主题）
pnpm build
pnpm dev --frontend gui --port 3789

# 启动 / 打包跨平台桌面端（Tauri v2）
pnpm dev:desktop
pnpm build:desktop
```

### 桌面端（Tauri v2）

`src-tauri/` 将本地 `acode` GUI 工作台封装为跨平台原生桌面应用。启动时 Rust 宿主会自动在本地空闲端口拉起 `node dist/cli.js --frontend gui`，轮询 `/api/health` 就绪后加载到原生 WebView，退出时自动回收子进程。

- **构建前提**：需要安装 [Rust 工具链](https://rustup.rs/)（`rustc`/`cargo`）及 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/)（Debian/Ubuntu 需安装 `libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`）。
- **常用环境变量**：
  - `ACODE_GUI_URL`：直接连接到已运行的本地 GUI 服务地址，不再重复拉起子进程。
  - `ACODE_WORKSPACE`：指定启动时的初始工作区目录。
  - `ACODE_NODE_BIN` / `ACODE_CLI_ENTRY`：自定义 Node.js 可执行文件或 `dist/cli.js` 入口路径。

## 常用交互命令与快捷键

- `/help`：查看所有可用斜杠命令
- `/model [编号 | 模型名]`、`/models [--all | --remote]`：查看或切换模型
- `/thinking [off | low | medium | high | xhigh | next]`：切换思考/推理强度（TUI 按 `Ctrl+O` 展开最近一次思考过程）
- `/mode [default | read-only | auto-edit | full-auto | next]`：查看或切换权限模式（TUI 空闲时可按 `Shift+Tab` 一键循环切换）
- `/lang [en | zh | toggle]`：切换中英文界面
- `/new`、`/sessions`、`/switch <id>`、`/fork`、`/compact`：会话管理与上下文压缩
- `/status`、`/tools`、`/skills`、`/memory`、`/mcp`、`/subagents`：查看当前运行状态、工具、技能、记忆、MCP 与子智能体

## 配置文件（`.acode/config.json` 或 `~/.acode/config.json`）

```json
{
  "defaultProvider": "openai",
  "defaultModel": "gpt-4o",
  "frontend": "tui",
  "locale": "zh",
  "permissionMode": "default",
  "subAgents": {
    "defaultModel": "gpt-4o-mini",
    "defaultThinkingLevel": "low",
    "roles": {
      "research": { "model": "gpt-4o-mini", "thinkingLevel": "off" },
      "worker": { "model": "gpt-4o", "thinkingLevel": "medium" }
    }
  },
  "mcpServers": {
    "local-fs": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    },
    "modern-stateless": {
      "transport": "streamable-http",
      "url": "https://example.com/mcp"
    },
    "legacy-stateful": {
      "transport": "sse",
      "url": "https://legacy.example.com/sse"
    },
    "auto-detect": {
      "transport": "auto",
      "url": "https://server.example.com/mcp"
    }
  },
  "plugins": []
}
```
