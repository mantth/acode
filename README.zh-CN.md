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
  - **程序性 + 陈述性记忆**：`skill_write` / `skill_delete` 允许智能体自行编写可复用的 `SKILL.md` 流程（工作区或全局作用域），后续会话通过 `skill_load` 加载 —— 与存储事实的 `memory_save` 区分。`skill_write` 是 `category: "write"` 工具，因此走审批与 diff 预览；全局作用域写入会正确地经过「工作区外写入」策略校验。
  - **可续做的上限打断**：当 `maxInnerSteps`、`maxToolCallsPerTurn` 或工具错误熔断导致本轮被截断时，返回前会向会话写入一份自然语言的**进度检查点** —— 已完成什么、还有哪些未执行、为什么停下。因此下一轮会接着做，而不是重做已完成的工作或悄悄丢掉剩余任务（可用 `context.progressCheckpoint: false` 关闭）。
  - **可配置的自主执行预算**：`maxInnerSteps` 与 `maxToolCallsPerTurn` 均默认 `0`，即完全无内置封顶 —— 两者完全以你的配置为准：设为正整数 `N` 即每轮最多 `N` 步 / `N` 次工具调用，设为 `0` 则不设限（不再有隐藏的内置上限）。每轮仍有墙钟截止时间、模型流空闲超时、工具与审批看门狗，并且随时可以 `abort`。相同只读调用反复返回同一结果、连续空响应或连续输出截断时，会带检查点停止，而不是继续空转。
- **多提供商 LLM 适配层**（`src/llm/`）：
  - 基于原生 `fetch` + SSE 流式解析，零重型 SDK 依赖：
    - `openai-compat`：支持 OpenAI Chat Completions（`/v1/chat/completions`）及所有兼容服务（DeepSeek、OpenRouter、Ollama、vLLM、通义千问、Moonshot 等）。
    - `openai-responses`：支持 OpenAI Responses API（`/v1/responses`），流式解析 `output_text`、`reasoning_summary_text` 与工具调用项。
    - `anthropic`：原生 Messages API，支持 `thinking` 思考块与 `cache_control` 提示词缓存。
    - `gemini`：原生 `streamGenerateContent?alt=sse`，支持思考过程与函数调用。
    - OpenCode Go（`opencode.ai/inference/go`）由内置 `opencode-provider` 插件支持：自动注入必需的按对话 `x-opencode-session` 请求头，并发送稳定的 `acode` User-Agent。指向 Go base URL 的 provider 会被自动包装；也可通过 `"plugins": ["opencode-provider"]` 或 `--plugin opencode-provider` 显式启用。
- **运行时权限模式与工作区安全**（`src/core/tool-authorizer.ts`）：
  - 支持四种权限模式实时切换，切换时自动清理旧的会话级临时审批缓存，并同步生效于子智能体：
    - `default`（默认）：遵循配置文件策略，读/记忆自动放行，写/执行/网络/MCP 与工作区外访问弹窗确认。
    - `read-only`（只读）：仅允许工作区读取与只读命令，拒绝写入、变更命令、网络与 MCP。
    - `auto-edit`（自动编辑）：自动允许工作区内文件编辑与只读命令，变更命令、网络与 MCP 仍需询问。
    - `full-auto`（完全自动）：自动批准所有工具调用（等同于 `-y` / `--auto-approve`）。
  - 可通过 `--permission-mode <mode>`、`ACODE_PERMISSION_MODE`、`/mode <mode>`、TUI 中按 `Shift+Tab` 或 GUI 输入框下拉菜单切换。
- **操作系统级沙箱后端**（`src/core/sandbox.ts`）：
  - `mxc`（Windows）：由 Microsoft Execution Containers 通过 `wxc-exec.exe` 在智能体进程之外强制执行策略，因此智能体无法修改配置放宽自身边界。仅工作区可写，宿主 home 与系统路径默认拒绝，网络出口默认禁止。在 `auto` 模式下优先于 docker —— 无需虚拟机或容器运行时。
  - `bwrap`（Linux，含零依赖 cBPF seccomp 过滤器）、`sandbox-exec`/seatbelt（macOS），以及跨平台的 `docker` 兜底；`auto` 探测最廉价的可用边界，`failClosed` 在所需后端缺失时拒绝无沙箱运行。
  - 严格的环境变量白名单避免凭证进入沙箱；Windows 下保留 `cmd.exe` 启动所需的 `SystemRoot`/`ComSpec`。
  - **Windows 的 MXC 后端属于可选安装。** 它刻意*不*声明为依赖（连可选 peer 都不是）：它带有约 119&nbsp;MB 的 Windows 二进制以及 `koffi`/`node-pty` 原生模块，声明后各平台安装时都会被拉进 lockfile。启用方式任选其一：
    1. 在项目内 `pnpm add -D @microsoft/mxc-sdk`
    2. 把 `wxc-exec.exe` 放到 `<ACODE_HOME>/bin/`（通常 `~/.acode/bin/`）
    3. 用 `sandbox.mxcExecPath` 指向已有的副本

    缺失时 `auto` 会直接跳过；显式设置 `mode: "mxc"` 且找不到时，除非 `failClosed: false`，否则带安装指引地拒绝运行。GUI 设置面板会显示实际生效的后端。
- **插件体系与解耦的前端适配器**（`src/plugins/`、`src/ui/tui/`、`src/ui/gui/`）：
  - 插件可注册自定义工具、斜杠命令、生命周期钩子（`onContextBuild`、`beforeModelCall`、`afterModelCall`、`beforeToolCall`、`afterToolCall`）、LLM 提供商以及前端适配器。
  - 默认内置零 React 依赖的原生终端 **TUI 插件**（`default-tui`）与跨平台 **Web GUI 工作台**（支持浅色 / 深色 / 跟随系统主题），共用同一套 `AgentController` + `AgentEventBus` 契约。
  - **交互式提问（`ask_question`）插件**（`plugins: ["ask-question"]`）：模型可以停下来问用户而不是自行猜测——给出问题与 1-8 个推荐选项（每项可带一行利弊说明），用户既可以一键选择，也可以自己输入自定义回答。TUI 渲染编号选项，GUI 渲染内联提问卡片，回答会作为普通工具结果返回给模型。无界面场景（子智能体、eval、ACP）不会阻塞当前轮次，而是降级为文字回答提示模型改用自然语言提问。
  - **程序化工具调用（PTC）插件**（`plugins: ["ptc"]`）：模型编写一段沙箱化 JavaScript 程序，通过 `await tools.<name>(args)` 在隔离的 QuickJS（WebAssembly）解释器内编排白名单工具调用——独立 JS 引擎，没有 `process`、`require`、文件系统、网络与定时器；循环、批量、重试、分支一次完成；中间结果不进入模型上下文，只返回程序最终值（EMNLP 2026 工业界论文实测多步工作流可减少约 77% 输入 token）。桥接工具直接返回已解析的值（JSON 对象/数组变为真实值，其余保持字符串），需要原始文本时用 `tools.<name>.raw()`；可用工具面**可配置**：`ptc.allowedTools`（显式工具名）或 `ptc.allowedCategories`（默认仅 `read`）；桥接调用会重新经过 `ToolAuthorizer`（分类策略与交互式审批依然生效，无授权上下文时整体 fail-closed），且 `ptc_execute` 本身的分类为 `custom` 而非 `network`；写文件/执行命令等工具不进沙箱，逐次调用的权限审批路径不会被绕过；每次执行的调用次数、堆内存与运行时长均有上限，且每次执行都使用全新的运行时，沙箱状态不会跨程序残留。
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
  - 基于 Node 24 内置 `node:sqlite`（WAL + FTS5）实现工作区/会话索引、全文消息检索、多层记忆存储与 Token 用量统计。
  - **可选索引作用域**（`storage.dbScope`）：`shared`（默认）保持单一 `~/.acode/acode.db`，行按 `workspace_id` 分区；`workspace` 为每个工作区在其数据目录下提供独立的 `acode.db`，因此实验性 checkout（或智能体迭代自身 harness 时）不会迁移到其他工作区的表结构，也不会把 L3 全局记忆泄漏进去。切换到 `workspace` 时会一次性复制历史共享索引，并在每个数据目录写入 `workspace.json` 清单以保证隔离索引下工作区仍可被发现。
- **会话隔离、多层记忆与上下文管理**（`src/memory/`、`src/context/`）：
  - 严格的工作区与会话隔离（`workspaceId` + `sessionId` 分区，叠加路径边界与符号链接逃逸防护）。
  - L0 工作态 / L1 会话 / L2 工作区（`AGENTS.md` / `CLAUDE.md` + SQLite）/ L3 全局记忆，支持 FTS5 自动召回与 `memory_*` 工具。
  - 面向提示词缓存优化的上下文组装、超大工具输出自动截断并落盘至临时文件、支持自动与手动无损 `/compact`。
- **子智能体派生**（`src/core/subagent.ts`）：
  - 内置 `spawn_subagent`（单个委派）与 `spawn_subagents`（有界并发扇出）工具，以及 `/subagents` 查看命令。
  - 每个子智能体运行在独立的子会话（`sub_*`）中，拥有独立上下文窗口、临时目录、可选模型覆盖、基于角色的工具权限裁剪（如只读 `research` 与完整 `worker`）、最大嵌套深度保护与级联中止。
- **自我验证与合并闸门**（`src/core/selfcheck.ts`）：
  - 内置 `selfcheck` 工具运行工作区校验套件，返回结构化 PASS/FAIL 判定与失败输出，让智能体确认改动是否正确而非猜测。
  - 校验项自动从 `package.json` 探测（`typecheck` / `lint` / `test`，并识别 pnpm / yarn / bun / npm 锁文件），也可通过 `selfCheck.commands` 显式指定。
  - `mergeGitWorktree` 将校验套件作为合并前闸门，校验失败则拒绝合并；同时拒绝合并仍有未提交改动的 worktree（否则这些改动会被静默丢弃）。
  - 全新 worktree 没有 `node_modules`，`selfCheck.autoInstall` 会先安装依赖，确保校验能真正执行。
- **Trace 记录与自我度量**（`src/core/trace.ts`）：
  - 所有 `AgentEvent` 追加写入 `<workspaceDataDir>/traces/` 下的按会话 JSONL 文件，支持按大小轮转。
  - 高频流式增量被合并为「每条消息 / 每次工具调用一条」`delta_summary` 记录，携带分片数、字符数与内容哈希 —— 文件很小，但行为漂移仍可检测。
  - 落盘前对载荷（工具参数、结果、消息）做截断与凭证类字符串脱敏；原始文本需通过 `trace.includeText` 显式开启。
  - 内置 `trace_summary` 工具把会话（或全部会话）聚合为轮次、工具调用数、工具错误率、单工具延迟、Token 用量、缓存命中率、压缩与纠偏次数 —— 判断「这次改动是否真的变好」所需的指标。
  - 子智能体子会话独立记录，即使其事件总线不会转发给父会话，委派出去的工作依然可度量。
- **离线 Eval 任务集**（`src/core/eval.ts`、`evals/`）：
  - 声明式 JSON 任务在一次性临时工作区与临时 HOME 中运行，任务之间、任务与真实文件系统之间互不污染。
  - 断言严格确定性：文件存在/内容/正则、命令退出码、工作区 selfcheck、工具调用次数、工具错误预算。不使用 LLM 打分，因此结论可信且不额外烧 token。
  - 每个任务回报本次运行的 trace 指标（轮次、工具调用数、工具错误率、Token、缓存命中率），`compareEvalReports()` 可把两次运行对比为「回归 / 修复 / 仍失败」。
  - 内置 `evals/smoke.json` 覆盖读 / 写 / 编辑 / shell / 缺失文件处理 / 校验通过。
  - `eval_run` 工具**默认关闭**（`evals.enabled` 默认 `false`），因为跑一次任务集要花真实 token。
  - **合并闸门**：设置 `evals.requireForMerge` 后，任务集会作为 worktree 合并闸门的一部分运行（排在廉价的 selfcheck 之后，因此构建已断时会在花 token 之前就失败）。通过率低于 `evals.minPassRate` —— 或套件文件缺失/无法解析 —— 都会拒绝合并，目标分支保持不变。

## 快速开始

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

Registry 已在 `pnpm-workspace.yaml` 中固定为 `https://registry.npmjs.org/`，保证所有机器与 CI 从同一源解析，`pnpm-lock.yaml` 不会再写入镜像专属的 tarball URL。若你的全局 pnpm/npm 配置指向镜像、又想在本机使用，请仅对该命令覆盖（`pnpm install --registry=<镜像>`），不要把针对其他 registry 生成的 lockfile 提交上来。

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
  "maxInnerSteps": 0,
  "maxToolCallsPerTurn": 0,
  "maxRepeatedToolResults": 2,
  "turnTimeoutMs": 1200000,
  "llmIdleTimeoutMs": 60000,
  "toolExecutionTimeoutMs": 300000,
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
  "plugins": [],
  "selfCheck": {
    "enabled": true,
    "commands": [],
    "autoInstall": true,
    "requireForMerge": true
  },
  "trace": {
    "enabled": true,
    "includeText": false,
    "includeFingerprints": true,
    "maxBytes": 8000000,
    "maxFiles": 2,
    "maxPayloadChars": 2000,
    "redact": true
  },
  "evals": {
    "enabled": false,
    "suites": ["evals/smoke.json"],
    "outputDir": ".acode/evals",
    "requireForMerge": false,
    "minPassRate": 1
  },
  "storage": {
    "dbScope": "shared"
  },
  "sandbox": {
    "mode": "auto",
    "allowNetwork": false,
    "failClosed": true
  }
}
```

`sandbox.mode: "auto"` picks the cheapest enforced boundary available: `mxc` on Windows (when `@microsoft/mxc-sdk` is installed), `bwrap` on Linux, seatbelt on macOS, and `docker` as a last resort`.

`maxInnerSteps` / `maxToolCallsPerTurn` 设为 `0` 表示不做任何步数 / 工具调用限制（不再有内置上限）。两者的默认值均为 `0`，因此开箱状态下限制一轮的只有各类看门狗、工具错误熔断与重复检测；设为正整数 `N` 即把每轮步数或工具调用精确限制在 `N` 次。长时间运行仍受配置的墙钟截止时间、模型流空闲超时、单工具看门狗以及随时可用的 `abort` 约束。

`trace.includeText` 默认 `false`：trace 只保留分片/字符数与 SHA-256 前缀而非流式文本，因此体积小、可长期留存。需要精确保留模型输出以便回放调试时再开启（建议同时保持 `trace.redact` 开启）。

`selfCheck.commands` 默认为 `[]`，即自动探测 `package.json` 中的 `typecheck` / `lint` / `test` 脚本。非 JS 项目或需要更严格校验时可显式配置：

```json
{
  "selfCheck": {
    "commands": [
      { "id": "typecheck", "command": "pnpm run typecheck" },
      { "id": "test", "command": "pnpm test" },
      { "id": "coverage", "command": "pnpm run coverage", "optional": true }
    ],
    "stopOnFirstFailure": false,
    "failOnMissingChecks": false
  }
}
```
