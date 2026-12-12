<p align="center">
  <img src="./assets/logo.svg" alt="acode logo" width="84" height="84" />
</p>

<h1 align="center">acode</h1>

<p align="center">
  <strong>A Lightweight Coding Agent</strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

A lightweight coding agent built in a single-package modular TypeScript architecture, inspired by **pi agent** and **Claude Code**.

## Features

- **Pi-Style Two-Layer Agent Loop** (`src/core/agent-loop.ts`):
  - **Outer Loop**: processes user turns and automatically drains queued follow-up inputs (`>> <msg>`).
  - **Inner Loop**: streams LLM responses, executes tools with output guarding and permission hooks, and supports **mid-turn steering** (`!steer <msg>` or typing while running) that skips pending tools cleanly and redirects the model immediately.
  - **Procedural + declarative memory**: `skill_write` / `skill_delete` let the agent author reusable `SKILL.md` procedures (workspace or global scope) that future sessions load via `skill_load` — distinct from `memory_save`, which stores facts. `skill_write` is a `category: "write"` tool, so it goes through approval and diff preview, and a global-scope write is correctly routed through the outside-workspace policy.
  - **Resumable limit interruptions**: when `maxInnerSteps`, `maxToolCallsPerTurn`, or the tool-error circuit breaker cuts a turn short, a plain-language **progress checkpoint** is written into the session before the loop returns — what was already done, what is still pending, and why it stopped. The next turn therefore resumes instead of redoing finished work or silently dropping the rest (disable with `context.progressCheckpoint: false`).
  - **Configurable autonomous turn budget**: both `maxInnerSteps` and `maxToolCallsPerTurn` default to `0`, i.e. no built-in cap at all — each is exactly what you configure, so a positive `N` caps a turn at `N` steps / `N` tool calls and `0` leaves it unbounded (there is no hidden built-in ceiling). Each turn still has a wall-clock deadline, each model stream has an idle timeout, each tool/approval has a watchdog, and `abort` always works. Identical successful read-only calls, repeated empty responses, and repeated output truncation stop with a checkpoint instead of looping.
- **Multi-Provider LLM Layer** (`src/llm/`):
  - Lightweight native `fetch` + SSE streaming adapters with zero heavy SDK bloat:
    - `openai-compat`: OpenAI Chat Completions (`/v1/chat/completions`) and all compatible services (DeepSeek, OpenRouter, Ollama, vLLM, Qwen, Moonshot, etc.).
    - `openai-responses`: OpenAI Responses API (`/v1/responses`) with streaming `output_text`, `reasoning_summary_text`, flat function tools, and `function_call`/`function_call_output` items.
    - `anthropic`: native Messages API with `thinking` blocks and `cache_control` prompt caching.
    - `gemini`: native `streamGenerateContent?alt=sse` with thoughts & function calling.
    - OpenCode Go (`opencode.ai/inference/go`) works through the bundled `opencode-provider` plugin: it injects the required per-conversation `x-opencode-session` header and a stable `acode` User-Agent. Providers pointing at the Go base URL are wrapped automatically; enable explicitly with `"plugins": ["opencode-provider"]` or `--plugin opencode-provider`.
- **Runtime Permission Modes & Workspace Security** (`src/core/tool-authorizer.ts`):
  - Switch between `default`, `read-only`, `auto-edit`, and `full-auto` at launch (`--permission-mode`, `ACODE_PERMISSION_MODE`, `-y`) or at runtime (`/mode`, `Shift+Tab` in TUI, or the GUI composer selector).
  - Switching modes automatically clears stale session approval caches and applies immediately to both the root session and spawned sub-agents.
- **OS Sandbox Backends** (`src/core/sandbox.ts`):
  - `mxc` (Windows): Microsoft Execution Containers enforce the policy through `wxc-exec.exe`, outside the agent process — so the agent cannot widen its own boundary by editing config. Only the workspace is writable, host home and system paths are denied by omission, and network egress defaults to deny. Chosen ahead of docker in `auto` mode because it needs no VM or container runtime.
  - `bwrap` (Linux) with a zero-dependency cBPF seccomp filter, `sandbox-exec`/seatbelt (macOS), and `docker` as the cross-platform fallback; `auto` probes for the cheapest available boundary and `failClosed` refuses to run unsandboxed when a requested backend is missing.
  - A strict env allowlist keeps credentials out of the sandbox, and Windows keeps the loader variables (`SystemRoot`/`ComSpec`) that `cmd.exe` needs to start.
  - **The Windows MXC backend is an optional install.** It is deliberately _not_ declared as a dependency (not even an optional peer): it ships ~119 MB of Windows binaries plus the `koffi`/`node-pty` native modules, and resolvers would otherwise pull that into every platform's lockfile. Provide it by any one of:
    1. `pnpm add -D @microsoft/mxc-sdk` in your project
    2. placing `wxc-exec.exe` in `<ACODE_HOME>/bin/` (usually `~/.acode/bin/`)
    3. setting `sandbox.mxcExecPath` to an existing copy

    When it is missing, `auto` simply skips it; requesting `mode: "mxc"` without it fails closed with install instructions unless `failClosed: false`. The GUI settings panel reports which backend is actually effective.
- **Plugin Architecture & Decoupled Frontend Adapters** (`src/plugins/`, `src/ui/tui/`, `src/ui/gui/`):
  - Plugins can register custom tools, slash commands, lifecycle hooks (`onContextBuild`, `beforeModelCall`, `afterModelCall`, `beforeToolCall`, `afterToolCall`), LLM providers, and **Frontend Adapters**.
  - Ships with a lightweight zero-React native terminal **TUI plugin** (`default-tui`) and a cross-platform **Web GUI workbench** sharing the exact same `AgentController` + `AgentEventBus` contract.
  - **Interactive questions (`ask_question`)** plugin (`plugins: ["ask-question"]`): the model can stop and ask the user instead of guessing — it supplies the question plus 1-8 recommended options (each with an optional one-line trade-off description) and the user either picks one with a click or types a custom answer. The TUI renders numbered options, the GUI renders an inline question card; the answer is returned as a normal tool result. Headless runs (sub-agents, eval, ACP) degrade to a text answer instead of blocking the turn.
  - **Programmatic Tool Calling (PTC)** plugin (`plugins: ["ptc"]`): the model writes one sandboxed JavaScript program that composes allowlisted tool calls — loops, batching, retries, branching — via `await tools.<name>(args)` inside an isolated QuickJS (WebAssembly) interpreter — a separate JS engine with no `process`, `require`, filesystem, network or timers. Intermediate results never enter the model context; only the program's return value is reported (EMNLP 2026 industry-track deployments measured ~77% fewer input tokens on multi-step workflows). Bridged tools resolve to parsed values (JSON objects/arrays become real values, everything else stays a string) with `tools.<name>.raw()` for the untouched payload. The tool surface is **configurable** via `ptc.allowedTools` (explicit names) or `ptc.allowedCategories` (default: `read` only), every bridged call is re-authorized through `ToolAuthorizer` (so category policy and interactive approval still apply), and the `ptc_execute` tool itself is categorized `custom` rather than `network`; per-program tool-call budget, heap cap and wall-clock timeout are enforced, and each run gets a fresh runtime so guest state never persists.
- **Bilingual UI (English / 简体中文)** (`src/i18n/`):
  - Full runtime EN/ZH switching across TUI and GUI via `--lang`, `ACODE_LANG`, `"locale"` config, `/lang`, or the GUI topbar toggle (slash command names remain English).
- **Built-in MCP Support** (`src/mcp/`):
  - Local `stdio` MCP servers
  - Modern **Streamable HTTP** (`streamable-http`, MCP 2025-03-26+) supporting both **stateless** and **stateful (`Mcp-Session-Id`)** servers
  - Legacy stateful **HTTP + SSE** (`sse`, MCP 2024-11-05)
  - `auto` mode: attempts Streamable HTTP first and automatically falls back to legacy SSE
- **Dual Storage (JSONL + SQLite)** (`src/storage/`):
  - Append-only tree-structured JSONL logs per session (source of truth, supports branching, forking, and non-destructive compaction).
  - Node 24 built-in `node:sqlite` (WAL + FTS5) for workspace/session index, full-text message search, multi-layer memories, and token usage tracking.
  - **Selectable index scope** (`storage.dbScope`): `shared` (default) keeps one `~/.acode/acode.db` whose rows are partitioned by `workspace_id`; `workspace` gives every workspace its own `acode.db` under its data dir, so an experimental checkout — or an agent iterating on its own harness — cannot migrate another workspace's schema or leak L3 global memories into it. Switching to `workspace` copies the legacy shared index once, and each data dir gets a `workspace.json` manifest so workspaces stay discoverable with isolated indexes.
- **Session Isolation, Multi-Layer Memory & Context Management** (`src/memory/`, `src/context/`):
  - Strict workspace & session isolation (`workspaceId` + `sessionId` partitioning + workspace path boundary checks).
  - L0 working / L1 session / L2 workspace (`AGENTS.md` / `CLAUDE.md` + SQLite) / L3 global memory with FTS5 auto-recall and `memory_*` tools.
  - Prompt-cache-friendly context assembly, oversized tool output truncation/spilling to session scratch files, and non-destructive auto/manual `/compact`.
- **Sub-Agent Derivation** (`src/core/subagent.ts`):
  - Built-in `spawn_subagent` (single delegation) and `spawn_subagents` (bounded parallel fan-out) tools plus `/subagents` inspection command.
  - Each sub-agent runs in an isolated child session (`sub_*`, linked via `parentSessionId` & `depth` in JSONL + SQLite) with its own context window, scratch dir, optional provider/model override, role-based tool scoping (e.g. read-only `research` vs full `worker`), max depth guard, and cascading abort.
- **Self-Verification & Merge Gate** (`src/core/selfcheck.ts`):
  - Built-in `selfcheck` tool runs the workspace verification suite and returns a structured PASS/FAIL verdict with the failing output, so the agent can confirm a change instead of guessing.
  - The suite is auto-detected from `package.json` (`typecheck` / `lint` / `test`, honoring pnpm / yarn / bun / npm lockfiles) and can be overridden via `selfCheck.commands`.
  - `mergeGitWorktree` runs the suite as a pre-merge gate and refuses to merge a branch that fails it; it also refuses to merge a worktree that still has uncommitted changes (which would otherwise be silently dropped).
  - Fresh worktrees have no `node_modules`; `selfCheck.autoInstall` installs dependencies first so checks can actually run.
- **Trace Sink & Self-Measurement** (`src/core/trace.ts`):
  - Every `AgentEvent` is recorded to append-only per-session JSONL files under `<workspaceDataDir>/traces/`, with size-based rotation.
  - High-frequency streaming deltas are coalesced into one `delta_summary` record per message / tool call, carrying chunk counts, character counts, and a content hash — small files, but behavioural drift stays detectable.
  - Payloads (tool args, results, messages) are truncated and scrubbed of credential-shaped strings before they touch disk; raw text is opt-in via `trace.includeText`.
  - Built-in `trace_summary` tool aggregates a session (or every session) into turns, tool-call counts, tool error rate, per-tool latency, token usage, cache hit ratio, compaction and steering counts — the metrics needed to tell whether a harness change actually improved things.
  - Sub-agent child sessions are traced independently, so delegated work is measurable even though its event bus is never forwarded to the parent.
- **Offline Eval Suites** (`src/core/eval.ts`, `evals/`):
  - Declarative JSON tasks run in throwaway workspace + home dirs, so tasks cannot contaminate each other or the real filesystem.
  - Checks are strictly deterministic — file existence/content/regex, command exit codes, workspace self-check, tool-usage counts, tool-error budget. No LLM-as-judge, so a comparison is actually meaningful and costs nothing extra.
  - Every task reports the trace metrics gathered during its run (turns, tool calls, tool error rate, tokens, cache hit ratio), and `compareEvalReports()` diffs two runs into regressions / fixed / still-failing.
  - Bundled `evals/smoke.json` covers read / write / edit / shell / missing-file handling / verify-green.
  - `eval_run` tool is **opt-in** (`evals.enabled`, default `false`) because a suite run spends real tokens.
  - **Merge gate**: set `evals.requireForMerge` to run the suites as part of the worktree merge gate (after the cheap self-check, so a broken build fails before any tokens are spent). A suite below `evals.minPassRate` — or a suite file that is missing/unparseable — refuses the merge, leaving the target branch untouched.

## Quick Start

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

The registry is pinned to `https://registry.npmjs.org/` in `pnpm-workspace.yaml`, so every machine and CI resolves from the same source and `pnpm-lock.yaml` never carries mirror-specific tarball URLs. If your global pnpm/npm config points at a mirror and you want to use it locally, override it for that command only (`pnpm install --registry=<mirror>`) — do not commit a lockfile generated against a different registry.

Configure an API key (or copy `.env.example`) and run the interactive TUI:

```bash
export OPENAI_API_KEY="sk-..."
pnpm dev

# Initialize a starter config.json (.acode/config.json or ~/.acode/config.json with --global)
pnpm dev init
pnpm dev init --global --provider deepseek --lang zh

# Launch with Chinese UI and auto-edit permission mode
pnpm dev --lang zh --permission-mode auto-edit

# Or use an OpenAI-compatible provider (e.g. DeepSeek / OpenRouter / Ollama)
pnpm dev --provider deepseek --model deepseek-chat
pnpm dev --provider openai-compat --base-url http://127.0.0.1:11434/v1 --model qwen2.5-coder:14b

# Single-shot headless mode
pnpm dev -p "Summarize the files in this repository"

# Cross-platform Web GUI workbench (Light / Dark / System theme)
pnpm build
pnpm dev --frontend gui --port 3789

# Cross-platform Desktop App (Tauri v2)
pnpm dev:desktop
pnpm build:desktop
```

### Desktop App (Tauri v2)

`src-tauri/` wraps the local `acode` GUI workbench into a native cross-platform desktop app. On startup, the Rust host automatically spawns `node dist/cli.js --frontend gui` on an ephemeral `127.0.0.1` port, waits for `/api/health`, opens the workbench in the native webview, and terminates the child process cleanly on exit.

- **Prerequisites**: [Rust toolchain](https://rustup.rs/) (`rustc`/`cargo`) and [Tauri v2 system dependencies](https://v2.tauri.app/start/prerequisites/) (on Debian/Ubuntu: `libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`).
- **Environment overrides**:
  - `ACODE_GUI_URL`: attach the desktop window to an already-running GUI server URL.
  - `ACODE_WORKSPACE`: initial workspace directory for the spawned backend.
  - `ACODE_NODE_BIN` / `ACODE_CLI_ENTRY`: custom Node.js binary or `dist/cli.js` entry path.

## Configuration (`.acode/config.json` or `~/.acode/config.json`)

```json
{
  "defaultProvider": "openai",
  "defaultModel": "gpt-4o",
  "frontend": "tui",
  "locale": "en",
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

Programmatic Tool Calling is configured under `ptc` (only used when `plugins` includes `ptc`):

```json
{
  "plugins": ["ptc"],
  "ptc": {
    "allowedTools": ["read", "grep", "glob", "web_search"],
    "allowedCategories": ["read"],
    "maxToolCalls": 24,
    "timeoutMs": 60000,
    "memoryLimitMb": 64
  }
}
```

`allowedTools` is an explicit name allowlist and takes precedence over `allowedCategories` when non-empty; unknown names are reported back to the model instead of being silently dropped. `allowedCategories` defaults to `["read"]`. Every bridged call is re-authorized through the same `ToolAuthorizer` a top-level tool call uses, so the normal category policy, outside-workspace/symlink guards, bash risk classification and interactive approval prompt all still apply — the allowlist is the *first* gate, not the only one. A call that the authorizer denies surfaces to the program as a thrown error it can catch, and PTC fails closed (refusing every bridged call) when no authorizer is wired.

`sandbox.mode: "auto"` picks the cheapest enforced boundary available: `mxc` on Windows (when `@microsoft/mxc-sdk` is installed), `bwrap` on Linux, seatbelt on macOS, and `docker` as a last resort.

`maxInnerSteps` / `maxToolCallsPerTurn` accept `0` to run without any step / tool-call limit (there is no built-in ceiling any more). Both `maxInnerSteps` and `maxToolCallsPerTurn` default to `0`, so out of the box only the watchdogs, the tool-error circuit breaker and the repeat-detection rails bound a turn; set a positive `N` to cap steps or tool calls per turn at exactly `N`. Long runs stay bounded by the configured wall-clock deadline, the model-stream idle timeout, the per-tool watchdog, and your own `abort`.

`trace.includeText` defaults to `false`: traces keep chunk/char counts and a SHA-256 prefix instead of the streamed text, so they stay small and safe to keep around. Set it to `true` (with `trace.redact` still on) when you need the actual model output for replay debugging.

`selfCheck.commands` defaults to `[]`, which auto-detects the `typecheck` / `lint` / `test` scripts from `package.json`. Set it explicitly for non-JS repos or a stricter suite, e.g.:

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
