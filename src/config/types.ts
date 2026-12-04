import { z } from "zod";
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
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().default(30_000),
  }),
]);
export type MCPServerConfig = z.infer<typeof MCPServerConfigSchema>;

export const ContextConfigSchema = z.object({
  contextWindow: z.number().int().positive().default(128_000),
  maxOutputTokens: z.number().int().positive().default(8_192),
  /** Trigger auto-compaction when estimated prompt tokens exceed this ratio of available budget */
  compactionThresholdRatio: z.number().min(0.3).max(0.95).default(0.78),
  /** Minimum number of recent entries to keep verbatim after compaction */
  keepRecentEntries: z.number().int().min(2).default(8),
  /** Max bytes per tool result before spilling full output to scratch file */
  toolOutputMaxBytes: z.number().int().min(512).default(8_192),
  /** Max lines per tool result before spilling full output to scratch file */
  toolOutputMaxLines: z.number().int().min(20).default(200),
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
});
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

export const PermissionPolicySchema = z.enum(["allow", "ask", "deny"]);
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
  /** Optional inner loop step limit for this sub-agent role */
  maxInnerSteps: z.number().int().min(0).max(200).optional(),
  /** Optional tool call limit per turn for this sub-agent role */
  maxToolCallsPerTurn: z.number().int().min(0).max(500).optional(),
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
  /** Default inner loop step limit for spawned sub-agents (0 = unlimited) */
  defaultMaxInnerSteps: z.number().int().min(0).max(200).default(15),
  /** Default total tool call limit per sub-agent turn (0 = unlimited) */
  defaultMaxToolCallsPerTurn: z.number().int().min(0).max(500).default(0),
});
export type SubAgentsConfig = z.infer<typeof SubAgentsConfigSchema>;

export const SkillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Additional skill directories to scan (absolute or relative to workspace root) */
  dirs: z.array(z.string()).default([]),
});
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

export const SandboxModeSchema = z.enum(["off", "auto", "bwrap", "seatbelt", "docker"]);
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

export const AgentConfigSchema = z.object({
  homeDir: z.string().optional(),
  defaultProvider: z.string().default("openai"),
  defaultModel: z.string().default(""),
  temperature: z.number().min(0).max(2).optional(),
  thinkingLevel: ThinkingLevelSchema.default("off"),
  thinkingBudgetTokens: z.number().int().positive().optional(),
  systemPrompt: z.string().optional(),
  frontend: z.string().default("tui"),
  locale: LocaleSchema.default("en"),
  permissionMode: PermissionModeSchema.default("default"),
  /** Maximum LLM steps per inner loop turn (0 or omitted = unlimited) */
  maxInnerSteps: z.number().int().min(0).default(0),
  /** Maximum individual tool executions per turn (0 or omitted = unlimited) */
  maxToolCallsPerTurn: z.number().int().min(0).default(0),
  /** Circuit breaker: stop turn after N consecutive failed tool executions (0 = disabled) */
  maxConsecutiveToolErrors: z.number().int().min(0).default(5),
  /** Maximum concurrent read-only tool calls within a single assistant turn (1 = sequential) */
  maxParallelTools: z.number().int().min(1).max(32).default(6),
  /** Automatic retry & exponential backoff policy for transient LLM errors */
  llmRetry: LLMRetryConfigSchema.default({
    maxRetries: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 15_000,
  }),
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  mcpServers: z.record(z.string(), MCPServerConfigSchema).default({}),
  plugins: z.array(z.string()).default([]),
  context: ContextConfigSchema.default({
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    compactionThresholdRatio: 0.78,
    keepRecentEntries: 8,
    toolOutputMaxBytes: 8_192,
    toolOutputMaxLines: 200,
  }),
  memory: MemoryConfigSchema.default({
    enabled: true,
    autoRecall: true,
    maxRecallItems: 6,
    loadWorkspaceInstructions: true,
    autoConsolidate: true,
    maxConsolidateItems: 5,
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
    defaultMaxInnerSteps: 15,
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
