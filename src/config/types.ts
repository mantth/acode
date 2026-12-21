import { z } from "zod";
import { TOOL_CATEGORIES } from "../core/types.js";
import { LOCALES } from "../i18n/index.js";

export const ProviderProtocolSchema = z.enum([
  "openai-compat",
  "openai-responses",
  "anthropic",
  "gemini",
]);
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;

export const ModelConfigObjectSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});
export type ModelConfigObject = z.infer<typeof ModelConfigObjectSchema>;

export const ModelEntrySchema = z.union([z.string().min(1), ModelConfigObjectSchema]);
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

export const ThinkingLevelSchema = z.enum(["off", "low", "medium", "high", "xhigh"]);
export const LocaleSchema = z.enum(LOCALES);

export const ProviderConfigSchema = z.object({
  protocol: ProviderProtocolSchema.default("openai-compat"),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  baseUrl: z.string().optional(),
  defaultModel: z.string().optional(),
  /** Optional list of available models for this provider (string IDs or detailed objects) */
  models: z.array(ModelEntrySchema).optional(),
  /** Internal marker set by loadConfig when `models` was explicitly specified in user config */
  modelsConfigured: z.boolean().optional(),
  /** When true, fetch remote /models by default and override configured models (auto-enabled by OPENAI_BASE_URL) */
  preferRemoteModels: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Whether to attach the current session ID as an HTTP request header (default false) */
  sendSessionIdHeader: z.boolean().optional(),
  /** HTTP header name used when `sendSessionIdHeader` is enabled (default "x-session-id") */
  sessionIdHeaderName: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /** Optional server-side response storage flag for OpenAI Responses API (default false) */
  store: z.boolean().optional(),
  /** Optional reasoning effort for OpenAI Responses API */
  reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const MCPServerConfigSchema = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().default(30_000),
  }),
  z.object({
    transport: z.enum(["streamable-http", "sse", "auto"]),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    /** Optional initial session ID for stateful Streamable HTTP servers */
    sessionId: z.string().optional(),
    /**
     * Protocol version negotiation strategy for Streamable HTTP:
     * - "auto" (default): probe MCP 2026-07-28 (`server/discover` + `subscriptions/listen`),
     *   transparently falling back to 2025-era `initialize` + `resources/subscribe` when unsupported.
     * - "legacy": skip 2026-07-28 probe and use 2025-era `initialize` directly.
     */
    protocolNegotiation: z.enum(["auto", "legacy"]).optional(),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().default(30_000),
  }),
]);
export type MCPServerConfig = z.infer<typeof MCPServerConfigSchema>;

export const ContextConfigSchema = z.object({
  contextWindow: z.number().int().positive().default(512_000),
  maxOutputTokens: z.number().int().positive().default(16_384),
  /** Trigger auto-compaction when estimated prompt tokens exceed this ratio of available budget */
  compactionThresholdRatio: z.number().min(0.3).max(0.95).default(0.78),
  /** Minimum number of recent entries to keep verbatim after compaction */
  keepRecentEntries: z.number().int().min(2).default(8),
  /** Max bytes per tool result before spilling full output to scratch file */
  toolOutputMaxBytes: z.number().int().min(512).default(8_192),
  /** Max lines per tool result before spilling full output to scratch file */
  toolOutputMaxLines: z.number().int().min(20).default(200),
  /**
   * Persist a resumable progress checkpoint when a turn is cut short by maxInnerSteps,
   * maxToolCallsPerTurn, or the tool-error circuit breaker (default: true).
   */
  progressCheckpoint: z.boolean().default(true),
});
export type ContextConfig = z.infer<typeof ContextConfigSchema>;

export const MemoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  autoRecall: z.boolean().default(true),
  maxRecallItems: z.number().int().min(0).max(50).default(6),
  loadWorkspaceInstructions: z.boolean().default(true),
  /** Automatically extract durable L1/L2/L3 memories during session compaction */
  autoConsolidate: z.boolean().default(true),
  /** Maximum durable memories saved per compaction consolidation pass */
  maxConsolidateItems: z.number().int().min(0).max(20).default(5),
  /** Automatically merge, rewrite, and prune outdated/low-value memories when idle or after compaction */
  autoReorganize: z.boolean().default(true),
  /** Minimum number of visible memories required before automatic reorganization triggers */
  reorganizeMinMemories: z.number().int().min(3).max(200).default(20),
  /** Minimum hours between automatic memory reorganization runs per workspace */
  reorganizeCooldownHours: z.number().min(0).max(720).default(24),
});
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

export const PermissionPolicySchema = z.enum(["allow", "ask", "deny"]);
export const ToolCategorySchema = z.enum(TOOL_CATEGORIES);
export const PermissionModeSchema = z.enum(["default", "read-only", "auto-edit", "full-auto"]);

export const PermissionsConfigSchema = z.object({
  read: PermissionPolicySchema.default("allow"),
  memory: PermissionPolicySchema.default("allow"),
  write: PermissionPolicySchema.default("ask"),
  execute: PermissionPolicySchema.default("ask"),
  /** Policy for verified read-only shell commands inside the workspace (e.g. ls, git status, rg) */
  executeReadOnly: PermissionPolicySchema.default("ask"),
  network: PermissionPolicySchema.default("ask"),
  mcp: PermissionPolicySchema.default("ask"),
  custom: PermissionPolicySchema.default("ask"),
  /** Policy for reading files outside workspaceRoot (default: ask for explicit approval) */
  outsideWorkspaceRead: PermissionPolicySchema.default("ask"),
  /** Policy for writing/editing files outside workspaceRoot (default: ask for explicit approval) */
  outsideWorkspaceWrite: PermissionPolicySchema.default("ask"),
  /** Optional trusted external directory roots treated as allowed without external escalation */
  allowedExternalRoots: z.array(z.string()).default([]),
});
export type PermissionsConfig = z.infer<typeof PermissionsConfigSchema>;

/**
 * Programmatic Tool Calling (PTC) sandbox policy.
 *
 * `allowedTools` is an explicit allowlist of tool names the sandboxed program may
 * call via `tools.<name>(...)`. When empty the bridge falls back to
 * `allowedCategories`. Every bridged call is still re-authorized by ToolAuthorizer.
 */
export const PtcOutputFormatSchema = z.enum(["json", "text"]);
export type PtcOutputFormat = z.infer<typeof PtcOutputFormatSchema>;

export const PtcConfigSchema = z.object({
  /** Explicit tool-name allowlist. Takes precedence over `allowedCategories` when non-empty. */
  allowedTools: z.array(z.string()).default([]),
  /** Category-based allowlist, used when `allowedTools` is empty. */
  allowedCategories: z.array(ToolCategorySchema).default(["read"]),
  /** Output format of `ptc_execute` results returned to the model (default "json"). */
  outputFormat: PtcOutputFormatSchema.default("json"),
  /** Max tool calls issued from inside one program (default 24). */
  maxToolCalls: z.number().int().min(1).max(500).optional(),
  /** Program wall-clock limit in ms (default 60_000, hard cap 300_000). */
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
  /** Heap limit for the QuickJS runtime, in MB (default 64, hard cap 512). */
  memoryLimitMb: z.number().int().min(8).max(512).optional(),
});
export type PtcConfig = z.infer<typeof PtcConfigSchema>;

export const SubAgentRoleConfigSchema = z.object({
  /** Optional provider override for this sub-agent role */
  provider: z.string().optional(),
  /** Optional model override for this sub-agent role */
  model: z.string().optional(),
  /** Optional thinking effort override for this sub-agent role */
  thinkingLevel: ThinkingLevelSchema.optional(),
  /** Optional read-only override for this sub-agent role */
  readOnly: z.boolean().optional(),
  /** Optional explicit tool allowlist for this sub-agent role */
  allowedTools: z.array(z.string()).optional(),
  /** Optional inner loop step limit for this sub-agent role (0 = unlimited) */
  maxInnerSteps: z.number().int().min(0).optional(),
  /** Optional tool call limit per turn for this sub-agent role (0 = unlimited) */
  maxToolCallsPerTurn: z.number().int().min(0).optional(),
});
export type SubAgentRoleConfig = z.infer<typeof SubAgentRoleConfigSchema>;

export const SubAgentsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Maximum nesting depth (0 = root only / no sub-agents, 2 = root -> child -> grandchild) */
  maxDepth: z.number().int().min(0).max(5).default(2),
  /** Maximum number of sub-agents allowed to run concurrently */
  maxConcurrent: z.number().int().min(1).max(16).default(4),
  /** Optional default LLM provider for spawned sub-agents (falls back to parent session provider) */
  defaultProvider: z.string().optional(),
  /** Optional default model for spawned sub-agents (falls back to provider default or parent model) */
  defaultModel: z.string().optional(),
  /** Optional default thinking level for spawned sub-agents (falls back to parent thinking level) */
  defaultThinkingLevel: ThinkingLevelSchema.optional(),
  /** Per-role overrides (e.g. "research", "worker", or custom role names) */
  roles: z.record(z.string(), SubAgentRoleConfigSchema).default({}),
  /** Default inner loop step limit for spawned sub-agents (0 = unlimited; default 0 = no ceiling) */
  defaultMaxInnerSteps: z.number().int().min(0).max(200).default(0),
  /** Default total tool call limit per sub-agent turn (0 = unlimited; default 0 = no ceiling) */
  defaultMaxToolCallsPerTurn: z.number().int().min(0).max(500).default(0),
});
export type SubAgentsConfig = z.infer<typeof SubAgentsConfigSchema>;

export const SkillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Additional skill directories to scan (absolute or relative to workspace root) */
  dirs: z.array(z.string()).default([]),
});
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

export const SandboxModeSchema = z.enum(["off", "auto", "bwrap", "seatbelt", "docker", "mxc"]);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

export const SandboxLimitsSchema = z.object({
  /** Max memory in MB (bwrap: RLIMIT_AS virtual memory; docker: --memory/--memory-swap; 0 = unlimited) */
  memoryMb: z.number().int().min(0).default(2048),
  /** Max CPU time in seconds per command (RLIMIT_CPU; 0 = unlimited) */
  cpuSeconds: z.number().int().min(0).default(120),
  /** Max processes/threads (fork-bomb guard; bwrap: RLIMIT_NPROC; docker: --pids-limit; 0 = unlimited) */
  maxPids: z.number().int().min(0).default(256),
  /** Max single file size written in MB (RLIMIT_FSIZE; 0 = unlimited) */
  maxFileSizeMb: z.number().int().min(0).default(128),
  /** Max open file descriptors (RLIMIT_NOFILE; 0 = unlimited) */
  maxOpenFiles: z.number().int().min(0).default(1024),
  /** Max /tmp tmpfs size in MB (0 = unlimited) */
  tmpfsSizeMb: z.number().int().min(0).default(256),
  /** Max CPUs for docker backend (--cpus; 0 = unlimited) */
  dockerCpus: z.number().min(0).default(2),
});
export type SandboxLimitsConfig = z.infer<typeof SandboxLimitsSchema>;

export const SandboxConfigSchema = z.object({
  /** OS-level sandbox backend for shell execution (default: off) */
  mode: SandboxModeSchema.default("off"),
  /** Allow outbound network access inside the sandbox (default: false) */
  allowNetwork: z.boolean().default(false),
  /** Container image used when mode is "docker" */
  dockerImage: z.string().default("node:22-slim"),
  /** Additional host paths mounted read-only inside the sandbox */
  extraReadOnlyPaths: z.array(z.string()).default([]),
  /** Additional host paths mounted writable inside the sandbox */
  extraWritablePaths: z.array(z.string()).default([]),
  /** When true, fail closed if requested sandbox binary is unavailable */
  failClosed: z.boolean().default(true),
  /**
   * Explicit path to `wxc-exec.exe` for the Windows MXC backend. When omitted, the binary is
   * discovered from `@microsoft/mxc-sdk` inside the resolved app directory or node_modules.
   */
  mxcExecPath: z.string().optional(),
  /** Containment tier for the MXC backend (default: "process") */
  mxcContainment: z.enum(["process", "isolation_session"]).default("process"),
  /** Shell used inside the Windows MXC sandbox (default: "pwsh", falls back to powershell.exe) */
  mxcShell: z.enum(["pwsh", "powershell", "git-bash", "cmd"]).default("pwsh"),
  /** Automatically mount existing PATH tool directories read-only inside Windows MXC (default: true) */
  mxcAllowPathReadOnly: z.boolean().default(true),
  /** Map non-root Windows workspaces (e.g. F:\dev) to a temporary subst virtual drive inside MXC so node/git stop at the drive root (default: true) */
  mxcVirtualDrive: z.boolean().default(true),
  /** Preferred drive letter (e.g. "Z") for Windows MXC virtual drive mapping; empty/omitted auto-picks an unused drive (Z..M) */
  mxcVirtualDriveLetter: z.string().optional(),
  /** Automatically detect MXC containment/drive-root blocks and temporarily downgrade the command to host shell with a visible warning (default: false) */
  mxcAutoFallback: z.boolean().default(false),
  /** OS-level CPU, memory, PID, file size, FD, and tmpfs limits */
  limits: SandboxLimitsSchema.default({
    memoryMb: 2048,
    cpuSeconds: 120,
    maxPids: 256,
    maxFileSizeMb: 128,
    maxOpenFiles: 1024,
    tmpfsSizeMb: 256,
    dockerCpus: 2,
  }),
});
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const LLMRetryConfigSchema = z.object({
  /** Maximum number of automatic retry attempts on transient 429/5xx/network errors (0 = disabled) */
  maxRetries: z.number().int().min(0).max(10).default(3),
  /** Initial backoff delay in milliseconds before the first retry */
  baseDelayMs: z.number().int().min(0).max(60_000).default(1_000),
  /** Maximum backoff delay cap in milliseconds */
  maxDelayMs: z.number().int().min(0).max(120_000).default(15_000),
});
export type LLMRetryConfig = z.infer<typeof LLMRetryConfigSchema>;

export const SelfCheckCommandSchema = z.object({
  /** Stable identifier used in reports and `selfcheck({ only: [...] })` */
  id: z.string().min(1),
  /** Shell command executed inside the workspace root */
  command: z.string().min(1),
  /** Per-command timeout override in milliseconds */
  timeoutMs: z.number().int().min(1_000).optional(),
  /** Report failure without failing the overall verdict */
  optional: z.boolean().optional(),
});
export type SelfCheckCommandConfig = z.infer<typeof SelfCheckCommandSchema>;

export const SelfCheckConfigSchema = z.object({
  /** Enable the `selfcheck` tool and the worktree merge gate */
  enabled: z.boolean().default(true),
  /** Explicit check suite; empty array auto-detects typecheck/lint/test from package.json */
  commands: z.array(SelfCheckCommandSchema).default([]),
  /** Default per-command timeout in milliseconds */
  timeoutMs: z.number().int().positive().default(300_000),
  /** Run the package manager install step when node_modules is missing (fresh worktrees) */
  autoInstall: z.boolean().default(true),
  /** Refuse to merge a worktree branch into the main branch when self-check fails */
  requireForMerge: z.boolean().default(true),
  /** Treat "no checks detected" as a failure (default: report but do not block) */
  failOnMissingChecks: z.boolean().default(false),
  /** Abort the remaining checks after the first required failure */
  stopOnFirstFailure: z.boolean().default(false),
});
export type SelfCheckConfig = z.infer<typeof SelfCheckConfigSchema>;

export const TraceConfigSchema = z.object({
  /** Record the agent event stream to per-session JSONL trace files */
  enabled: z.boolean().default(true),
  /** Store streamed text content (default: false, only counts + hashes are kept) */
  includeText: z.boolean().default(false),
  /** Store coalesced delta summaries (chunk / char counts + content hash) */
  includeFingerprints: z.boolean().default(true),
  /** Max trace file size per session before rotation */
  maxBytes: z.number().int().positive().default(8_000_000),
  /** Rotated copies kept alongside the active trace file */
  maxFiles: z.number().int().min(1).max(20).default(2),
  /** Max characters retained for any single string payload field */
  maxPayloadChars: z.number().int().min(64).default(2_000),
  /** Scrub credential-shaped strings before writing to disk */
  redact: z.boolean().default(true),
});
export type TraceConfig = z.infer<typeof TraceConfigSchema>;

export const StorageConfigSchema = z.object({
  /**
   * Where the SQLite index lives.
   *
   * - `shared` (default): one `~/.acode/acode.db` for every workspace. Rows are partitioned
   *   by `workspace_id`, so data is logically separate, but the *schema* and the global (L3)
   *   memory layer are common to all workspaces.
   * - `workspace`: one `acode.db` per workspace data dir. A checkout or worktree opened as its
   *   own workspace then has a fully independent index — including schema and global memories —
   *   which is what you want when an agent experiments on its own harness.
   *
   * Switching to `workspace` copies the legacy shared file once so no history is lost.
   */
  dbScope: z.enum(["shared", "workspace"]).default("shared"),
});
export type StorageConfig = z.infer<typeof StorageConfigSchema>;

export const EvalsConfigSchema = z.object({
  /** Enable the `eval_run` tool. Off by default: eval runs spend real tokens. */
  enabled: z.boolean().default(false),
  /** Suite files to expose, relative to the workspace root */
  suites: z.array(z.string()).default([]),
  /** Default directory for persisted run reports, relative to the workspace root */
  outputDir: z.string().optional(),
  /**
   * Also run `suites` as part of the worktree merge gate. Requires `enabled` (it spends
   * real tokens) and is off by default so a merge never silently costs money.
   */
  requireForMerge: z.boolean().default(false),
  /** Minimum pass rate a suite must reach before a merge is allowed (0..1). */
  minPassRate: z.number().min(0).max(1).default(1),
});
export type EvalsConfig = z.infer<typeof EvalsConfigSchema>;

export const AgentConfigSchema = z.object({
  homeDir: z.string().optional(),
  defaultProvider: z.string().default("openai"),
  defaultModel: z.string().default(""),
  temperature: z.number().min(0).max(2).optional(),
  thinkingLevel: ThinkingLevelSchema.default("off"),
  thinkingBudgetTokens: z.number().int().positive().optional(),
  systemPrompt: z.string().optional(),
  appendSystemPrompt: z.string().optional(),
  frontend: z.string().default("tui"),
  locale: LocaleSchema.default("en"),
  permissionMode: PermissionModeSchema.default("default"),
  /**
   * Maximum LLM steps per inner loop turn. Defaults to 0 (no built-in ceiling):
   * `0` = unlimited; any positive N is enforced exactly as configured.
   */
  maxInnerSteps: z.number().int().min(0).default(0),
  /**
   * Maximum individual tool executions per turn. Defaults to 0 (no built-in ceiling):
   * `0` = unlimited; any positive N is enforced exactly as configured.
   */
  maxToolCallsPerTurn: z.number().int().min(0).default(0),
  /** Circuit breaker: stop turn after N consecutive failed tool executions (0 = disabled) */
  maxConsecutiveToolErrors: z.number().int().min(0).default(5),
  /** Stop an unchanged read-only call + result after this many executions (0 = disabled) */
  maxRepeatedToolResults: z.number().int().min(0).default(2),
  /** Stop turn after N consecutive length-truncated model responses (0 = disabled) */
  maxConsecutiveLengthResponses: z.number().int().min(0).default(2),
  /** Automatic recovery retries when the model returns an empty response (0 = stop immediately) */
  maxEmptyResponseRetries: z.number().int().min(0).default(1),
  /** Maximum wall-clock time for one inner turn (0 = disabled) */
  turnTimeoutMs: z.number().int().min(0).default(1_200_000),
  /** Abort an LLM stream after this long without a provider event (0 = disabled) */
  llmIdleTimeoutMs: z.number().int().min(0).default(60_000),
  /** Maximum wait for a tool/approval before aborting it (0 = disabled) */
  toolExecutionTimeoutMs: z.number().int().min(0).default(300_000),
  /** Grace period for an aborted tool to finish before returning a timeout result */
  toolTimeoutGraceMs: z.number().int().min(0).default(2_000),
  /** Maximum concurrent read-only tool calls within a single assistant turn (1 = sequential) */
  maxParallelTools: z.number().int().min(1).max(32).default(6),
  /** Automatic retry & exponential backoff policy for transient LLM errors */
  llmRetry: LLMRetryConfigSchema.default({
    maxRetries: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 15_000,
  }),
  selfCheck: SelfCheckConfigSchema.default({
    enabled: true,
    commands: [],
    timeoutMs: 300_000,
    autoInstall: true,
    requireForMerge: true,
    failOnMissingChecks: false,
    stopOnFirstFailure: false,
  }),
  trace: TraceConfigSchema.default({
    enabled: true,
    includeText: false,
    includeFingerprints: true,
    maxBytes: 8_000_000,
    maxFiles: 2,
    maxPayloadChars: 2_000,
    redact: true,
  }),
  storage: StorageConfigSchema.default({ dbScope: "shared" }),
  evals: EvalsConfigSchema.default({
    enabled: false,
    suites: [],
    requireForMerge: false,
    minPassRate: 1,
  }),
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  mcpServers: z.record(z.string(), MCPServerConfigSchema).default({}),
  plugins: z.array(z.string()).default([]),
  /** Programmatic Tool Calling sandbox policy (used when the `ptc` plugin is enabled). */
  ptc: PtcConfigSchema.default({
    allowedTools: [],
    allowedCategories: ["read"],
    outputFormat: "json",
  }),
  context: ContextConfigSchema.default({
    contextWindow: 512_000,
    maxOutputTokens: 16_384,
    compactionThresholdRatio: 0.78,
    keepRecentEntries: 8,
    toolOutputMaxBytes: 8_192,
    toolOutputMaxLines: 200,
    progressCheckpoint: true,
  }),
  memory: MemoryConfigSchema.default({
    enabled: true,
    autoRecall: true,
    maxRecallItems: 6,
    loadWorkspaceInstructions: true,
    autoConsolidate: true,
    maxConsolidateItems: 5,
    autoReorganize: true,
    reorganizeMinMemories: 20,
    reorganizeCooldownHours: 24,
  }),
  permissions: PermissionsConfigSchema.default({
    read: "allow",
    memory: "allow",
    write: "ask",
    execute: "ask",
    executeReadOnly: "ask",
    network: "ask",
    mcp: "ask",
    custom: "ask",
    outsideWorkspaceRead: "ask",
    outsideWorkspaceWrite: "ask",
    allowedExternalRoots: [],
  }),
  subAgents: SubAgentsConfigSchema.default({
    enabled: true,
    maxDepth: 2,
    maxConcurrent: 4,
    roles: {},
    defaultMaxInnerSteps: 0,
    defaultMaxToolCallsPerTurn: 0,
  }),
  skills: SkillsConfigSchema.default({
    enabled: true,
    dirs: [],
  }),
  sandbox: SandboxConfigSchema.default({
    mode: "off",
    allowNetwork: false,
    dockerImage: "node:22-slim",
    extraReadOnlyPaths: [],
    extraWritablePaths: [],
    failClosed: true,
    mxcContainment: "process",
    mxcShell: "pwsh",
    mxcAllowPathReadOnly: true,
    mxcVirtualDrive: true,
    mxcAutoFallback: false,
    limits: {
      memoryMb: 2048,
      cpuSeconds: 120,
      maxPids: 256,
      maxFileSizeMb: 128,
      maxOpenFiles: 1024,
      tmpfsSizeMb: 256,
      dockerCpus: 2,
    },
  }),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;
