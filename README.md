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
- **Multi-Provider LLM Layer** (`src/llm/`):
  - Lightweight native `fetch` + SSE streaming adapters with zero heavy SDK bloat:
    - `openai-compat`: OpenAI Chat Completions (`/v1/chat/completions`) and all compatible services (DeepSeek, OpenRouter, Ollama, vLLM, Qwen, Moonshot, etc.).
    - `openai-responses`: OpenAI Responses API (`/v1/responses`) with streaming `output_text`, `reasoning_summary_text`, flat function tools, and `function_call`/`function_call_output` items.
    - `anthropic`: native Messages API with `thinking` blocks and `cache_control` prompt caching.
    - `gemini`: native `streamGenerateContent?alt=sse` with thoughts & function calling.
- **Runtime Permission Modes & Workspace Security** (`src/core/tool-authorizer.ts`):
  - Switch between `default`, `read-only`, `auto-edit`, and `full-auto` at launch (`--permission-mode`, `ACODE_PERMISSION_MODE`, `-y`) or at runtime (`/mode`, `Shift+Tab` in TUI, or the GUI composer selector).
  - Switching modes automatically clears stale session approval caches and applies immediately to both the root session and spawned sub-agents.
- **Plugin Architecture & Decoupled Frontend Adapters** (`src/plugins/`, `src/ui/tui/`, `src/ui/gui/`):
  - Plugins can register custom tools, slash commands, lifecycle hooks (`onContextBuild`, `beforeModelCall`, `afterModelCall`, `beforeToolCall`, `afterToolCall`), LLM providers, and **Frontend Adapters**.
  - Ships with a lightweight zero-React native terminal **TUI plugin** (`default-tui`) and a cross-platform **Web GUI workbench** sharing the exact same `AgentController` + `AgentEventBus` contract.
- **Bilingual UI (English / 简体中文)** (`src/i18n/`):
  - Full runtime EN/ZH switching across TUI and GUI via `--lang`, `ACODE_LANG`, `"locale"` config, `/lang`, or the GUI topbar toggle (slash command names remain English).
- **Built-in MCP Support** (`src/mcp/`):
  - Local `stdio` MCP servers
  - Modern **Streamable HTTP** (`streamable-http`, MCP 2025-03-26+) supporting both **stateless** and **stateful (`Mcp-Session-Id`)** servers
  - Legacy stateful **HTTP + SSE** (`sse`, MCP 2024-11-05)
  - `auto` mode: attempts Streamable HTTP first and automatically falls back to legacy SSE
- **Dual Storage (JSONL + SQLite)** (`src/storage/`):
  - Append-only tree-structured JSONL logs per session (source of truth, supports branching, forking, and non-destructive compaction).
  - Node 22 built-in `node:sqlite` (WAL + FTS5) for workspace/session index, full-text message search, multi-layer memories, and token usage tracking.
- **Session Isolation, Multi-Layer Memory & Context Management** (`src/memory/`, `src/context/`):
  - Strict workspace & session isolation (`workspaceId` + `sessionId` partitioning + workspace path boundary checks).
  - L0 working / L1 session / L2 workspace (`AGENTS.md` / `CLAUDE.md` + SQLite) / L3 global memory with FTS5 auto-recall and `memory_*` tools.
  - Prompt-cache-friendly context assembly, oversized tool output truncation/spilling to session scratch files, and non-destructive auto/manual `/compact`.
- **Sub-Agent Derivation** (`src/core/subagent.ts`):
  - Built-in `spawn_subagent` (single delegation) and `spawn_subagents` (bounded parallel fan-out) tools plus `/subagents` inspection command.
  - Each sub-agent runs in an isolated child session (`sub_*`, linked via `parentSessionId` & `depth` in JSONL + SQLite) with its own context window, scratch dir, optional provider/model override, role-based tool scoping (e.g. read-only `research` vs full `worker`), max depth guard, and cascading abort.

## Quick Start

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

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
