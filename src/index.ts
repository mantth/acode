export {
  ACP_PROTOCOL_VERSION,
  type AcpMcpServerSpec,
  type AcpPromptContentBlock,
  type AcpRuntimeFactoryParams,
  AcpServer,
  type AcpServerOptions,
  extractAcpPromptInput,
  normalizeAcpMcpServers,
} from "./acp/server.js";
export { runCli } from "./cli.js";
export {
  buildDefaultConfigTemplate,
  type InitConfigOptions,
  type InitConfigResult,
  initConfig,
  resolveInitConfigPath,
} from "./config/init.js";
export {
  BUILTIN_PROVIDERS,
  type LoadConfigOptions,
  loadConfig,
  normalizeModelEntry,
  resolveHomeDir,
  resolveModelLimits,
  resolveProviderApiKey,
} from "./config/loader.js";
export {
  type AgentConfig,
  AgentConfigSchema,
  type ContextConfig,
  LocaleSchema,
  type MCPServerConfig,
  type MemoryConfig,
  type ModelConfigObject,
  ModelConfigObjectSchema,
  type ModelEntry,
  ModelEntrySchema,
  PermissionModeSchema,
  type PermissionsConfig,
  type ProviderConfig,
  type ProviderProtocol,
  type SelfCheckCommandConfig,
  SelfCheckCommandSchema,
  type SelfCheckConfig,
  SelfCheckConfigSchema,
  type SkillsConfig,
  SkillsConfigSchema,
  type SubAgentRoleConfig,
  SubAgentRoleConfigSchema,
  type SubAgentsConfig,
  SubAgentsConfigSchema,
  ThinkingLevelSchema,
} from "./config/types.js";
export {
  type BuildContextInput,
  type BuiltContext,
  ContextBuilder,
  DEFAULT_SYSTEM_PROMPT,
} from "./context/builder.js";
export {
  type CompactionConsolidationOptions,
  type CompactSessionOptions,
  type CompactSessionResult,
  ContextCompactor,
} from "./context/compactor.js";
export {
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolsTokens,
  evaluateTokenBudget,
  type TokenBudgetSummary,
} from "./context/token-budget.js";
export { AgentLoop, type AgentLoopDependencies } from "./core/agent-loop.js";
export {
  analyzeBashCommand,
  type BashCommandAnalysis,
  type BashCommandRisk,
} from "./core/bash-policy.js";
export {
  CheckpointManager,
  type CheckpointSummary,
  type FileCheckpointSnapshot,
  type UndoResult,
} from "./core/checkpoint.js";
export { buildToolApprovalDiff, generateUnifiedDiff } from "./core/diff.js";
export {
  compareEvalReports,
  createEvalTools,
  describeSuite,
  type EvalCheck,
  type EvalCheckResult,
  type EvalGateResult,
  type EvalGateSuiteResult,
  type EvalSuite,
  type EvalSuiteInput,
  type EvalSuiteReport,
  EvalSuiteSchema,
  type EvalTask,
  type EvalTaskInput,
  type EvalTaskResult,
  EvalTaskSchema,
  formatEvalGateResult,
  formatEvalReport,
  loadEvalSuite,
  type RunEvalGateOptions,
  type RunEvalSuiteOptions,
  resolveEvalSuitePaths,
  runEvalGate,
  runEvalSuite,
} from "./core/eval.js";
export { AgentEventBus, type EventListener } from "./core/event-bus.js";
export {
  type FormatProgressOptions,
  formatProgressCheckpoint,
  isProgressCheckpoint,
  PROGRESS_CHECKPOINT_KIND,
  type ProgressCheckpoint,
  type ProgressCheckpointReason,
  type ProgressToolCall,
  type ProgressToolStatus,
  summarizeToolArgs,
  summarizeToolResult,
  toProgressToolCall,
} from "./core/progress.js";
export {
  LLMRequestPipeline,
  type LLMRequestPipelineDeps,
  type PrepareLLMRequestParams,
} from "./core/request-pipeline.js";
export {
  type CreateRuntimeContainerOptions,
  createRuntimeContainer,
  disposeRuntimeContainer,
  type RuntimeContainer,
} from "./core/runtime-container.js";
export {
  buildMxcEnv,
  buildMxcPolicy,
  buildSeatbeltProfile,
  type MxcPolicyInput,
  type ResolvedSandboxBackend,
  resolveMxcExecPath,
  resolveSandboxBackend,
  rewriteMxcVirtualDrivePaths,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
  toMxcPath,
  wrapCommandWithSandbox,
} from "./core/sandbox.js";
export {
  createSelfCheckTools,
  detectPackageManager,
  detectSelfCheckCommands,
  formatSelfCheckReport,
  type PackageManager,
  type RunSelfCheckOptions,
  runSelfCheck,
  type SelfCheckCommand,
  type SelfCheckReason,
  type SelfCheckReport,
  type SelfCheckStepResult,
} from "./core/selfcheck.js";
export {
  createSessionMessagingTools,
  type SendSessionMessageInput,
  type SessionMessageListener,
  SessionMessenger,
} from "./core/session-messenger.js";
export {
  type CreateSessionRuntimeOptions,
  type FromContainerOptions,
  SessionRuntime,
} from "./core/session-runtime.js";
export {
  createSubAgentTools,
  SubAgentManager,
  type SubAgentManagerDeps,
  type SubAgentParentContext,
  type SubAgentRunOptions,
  type SubAgentRunResult,
} from "./core/subagent.js";
export {
  isTimeoutError,
  type RunToolOptions,
  runToolWithTimeout,
  StreamTimeoutController,
  type StreamTimeoutOptions,
  TimeoutError,
} from "./core/timeouts.js";
export {
  type ToolApprovalHandler,
  type ToolAuthorizationResult,
  ToolAuthorizer,
} from "./core/tool-authorizer.js";
export {
  aggregateTrace,
  createTraceSink,
  createTraceTools,
  deleteTraceFiles,
  formatTraceSummary,
  readTraceFile,
  redactSecrets,
  sanitizeTraceValue,
  summarizeTraceFile,
  TRACE_RECORD_VERSION,
  type TraceRecord,
  TraceSink,
  type TraceSinkOptions,
  type TraceSinkStats,
  type TraceSummary,
  type TraceToolStats,
  traceFilePath,
} from "./core/trace.js";
export * from "./core/types.js";
export {
  computeWorkspaceId,
  createWorkspaceContext,
  type DbScope,
  discoverWorkspaceManifests,
  getSessionScratchDir,
  inspectScopedPath,
  migrateLegacyDb,
  resolveRealPathWithFallback,
  resolveScopedPath,
  resolveWorkspaceDbPath,
  type ScopedPathInspection,
  WORKSPACE_MANIFEST_FILE,
  type WorkspaceContext,
  type WorkspaceManifest,
} from "./core/workspace.js";
export {
  getCommandDescription,
  LOCALES,
  type Locale,
  localeDisplayName,
  normalizeLocale,
  pickText,
  toggleLocale,
} from "./i18n/index.js";
export {
  type DetectedProvider,
  detectProviderFromBaseUrl,
  resolveProviderDisplayName,
} from "./llm/provider-detect.js";
export { AnthropicProvider } from "./llm/providers/anthropic.js";
export { GeminiProvider } from "./llm/providers/gemini.js";
export { OpenAICompatProvider } from "./llm/providers/openai-compat.js";
export {
  OpenAIResponsesProvider,
  type OpenAIResponsesProviderOptions,
} from "./llm/providers/openai-responses.js";
export {
  DEFAULT_SESSION_ID_HEADER,
  normalizeSessionIdHeaderName,
  type SessionIdHeaderOptions,
  SessionIdHeaderResolver,
  sanitizeSessionId,
} from "./llm/providers/session-header.js";
export {
  type ListModelsOptions,
  LLMProviderRegistry,
  type ProviderFactory,
} from "./llm/registry.js";
export {
  computeRetryDelayMs,
  createLLMHttpError,
  isRetryableLLMError,
  LLMHttpError,
  parseRetryAfterMs,
  type RetryDecision,
  type RetryDelayOptions,
  sleepWithAbort,
} from "./llm/retry.js";
export { parseSSEStream, type SSEMessage, safeJsonParseObject } from "./llm/sse.js";
export type {
  ListedModel,
  LLMProvider,
  LLMRequest,
  LLMStreamEvent,
  LLMToolSchema,
  RemoteModelInfo,
} from "./llm/types.js";
export { MCPManager } from "./mcp/manager.js";
export { type ConnectedMCPClient, connectMCPServer } from "./mcp/transport-factory.js";
export {
  type ConsolidateMemoriesOptions,
  type ConsolidateMemoriesResult,
  type ExtractedMemoryCandidate,
  isDuplicateMemory,
  MemoryConsolidator,
  parseConsolidatedMemoriesResponse,
} from "./memory/consolidator.js";
export { MemoryManager, type MemorySessionScope, type SaveMemoryInput } from "./memory/manager.js";
export {
  MemoryReorganizer,
  type ParsedReorganizePlan,
  parseReorganizeResponse,
  type ReorganizeMemoriesOptions,
  type ReorganizeMemoriesResult,
  shouldAutoReorganize,
} from "./memory/reorganizer.js";
export { createMemoryTools } from "./memory/tools.js";
export {
  formatWorkspaceInstructions,
  type InstructionFile,
  loadWorkspaceInstructions,
} from "./memory/workspace-loader.js";
export {
  type ArborInboxItem,
  type ArborInboxPluginOptions,
  type ArborPendingApproval,
  createArborInboxPlugin,
} from "./plugins/arbor-inbox/index.js";
export {
  ASK_QUESTION_UNAVAILABLE_MESSAGE,
  type AskQuestionArgs,
  type AskQuestionPluginOptions,
  askQuestionPlugin,
  createAskQuestionPlugin,
  createAskQuestionTool,
} from "./plugins/ask-question/index.js";
export { builtinCommandsPlugin } from "./plugins/builtin-commands.js";
export { PluginHost } from "./plugins/host.js";
export {
  createInteractiveUIPlugin,
  createInteractiveUITool,
  INTERACTIVE_UI_TOOL_NAME,
  INTERACTIVE_UI_UNAVAILABLE_MESSAGE,
  type InteractiveUIPluginOptions,
  interactiveUIPlugin,
  type RenderUIArgs,
} from "./plugins/interactive-ui/index.js";
export {
  createPtcExecuteTool,
  createPtcPlugin,
  type PtcErrorKind,
  type PtcOutputFormat,
  type PtcPluginOptions,
  type PtcStructuredResult,
  type PtcToolCallRecord,
  ptcPlugin,
} from "./plugins/ptc/index.js";
export {
  createRgTool,
  createRipgrepPlugin,
  probeRipgrep,
  type RipgrepPluginOptions,
  type RipgrepProbeResult,
} from "./plugins/ripgrep/index.js";
export {
  type ContextGrowthPoint,
  createTraceInspectorPlugin,
  extractContextGrowthSeries,
  listTraceSessions,
  loadTraceSnapshot,
  type TraceChartMode,
  type TraceInspectorPluginOptions,
  type TraceInspectorSnapshot,
  type TraceSessionListItem,
} from "./plugins/trace-inspector/index.js";
export type {
  AgentController,
  AgentPlugin,
  BeforeToolCallHookResult,
  ContextSegment,
  FrontendAdapter,
  MCPServerStatus,
  PluginAction,
  PluginAPI,
  PluginHooks,
  PluginNotification,
  PluginNotificationEvent,
  PluginNotificationInput,
  PluginPanel,
  PluginPanelActionRequest,
  PluginPanelInput,
  PluginStatusItem,
  PluginStatusItemInput,
  SlashCommand,
  SlashCommandContext,
} from "./plugins/types.js";
export {
  buildDeepSeekToolEndpoint,
  createAutoWebSearchProvider,
  createBraveSearchProvider,
  createDeepSeekFetchProvider,
  createDeepSeekSearchPlugin,
  createDeepSeekSearchProvider,
  createDeepSeekWebTools,
  createDirectHttpFetchProvider,
  createSearXNGSearchProvider,
  createTavilySearchProvider,
  createWebFetchPlugin,
  createWebFetchTool,
  createWebSearchPlugin,
  createWebSearchTool,
  type DeepSeekSearchPluginOptions,
  type DeepSeekWebToolsOptions,
  type DirectHttpFetchProviderOptions,
  deepseekSearchPlugin,
  formatFetchResult,
  formatSearchResults,
  hasDeepSeekCredentials,
  htmlToReadableText,
  validateFetchUrl,
  type WebFetchPluginOptions,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResult,
  type WebSearchBackendOptions,
  type WebSearchPluginOptions,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResultItem,
  webFetchPlugin,
  webSearchPlugin,
} from "./plugins/web/index.js";
export {
  type DiscoverSkillsOptions,
  discoverSkills,
  type LoadedSkill,
  loadSkillInstructions,
  parseSkillMarkdown,
  readSkillResourceFile,
  type SkillMetadata,
  type SkillScope,
} from "./skills/loader.js";
export { SkillManager } from "./skills/manager.js";
export {
  buildSkillMarkdown,
  createSkillTools,
  isValidSkillName,
} from "./skills/tools.js";
export {
  type ActiveBranchWindow,
  type BranchSummaryEntry,
  type CompactionEntry,
  type CustomEntry,
  JsonlSessionStore,
  type MessageEntry,
  type SessionEntry,
  type SessionMetaEntry,
} from "./storage/jsonl-store.js";
export { SessionRepository } from "./storage/session-repo.js";
export {
  buildSafeFtsQuery,
  type MemoryRecord,
  type MemoryScope,
  type MessageSearchHit,
  type SessionRecord,
  SqliteStore,
} from "./storage/sqlite-store.js";
export {
  BackgroundProcessManager,
  type BackgroundProcessSnapshot,
  type BackgroundProcessStatus,
  createBackgroundProcessTools,
} from "./tools/background-process.js";
export {
  applyLineEnding,
  applyTextEdit,
  detectLineEnding,
  type LineEnding,
  normalizeLineEndings,
  type TextEditResult,
} from "./tools/builtin/edit-match.js";
export { createBuiltinTools } from "./tools/builtin/index.js";
export {
  type GuardedOutput,
  guardToolOutput,
  type OutputGuardOptions,
} from "./tools/output-guard.js";
export { ToolRegistry } from "./tools/registry.js";
export {
  createTodoParallelRunnerTool,
  createTodoTools,
  formatTodoSummary,
  partitionReadyTodos,
  type ReadyTodosPartition,
  type RunTodosParallelOptions,
  type TodoChangeListener,
  TodoManager,
  type TodoParallelRunItemResult,
} from "./tools/todo.js";
export {
  createGuiPlugin,
  defaultGuiPlugin,
  GuiFrontendAdapter,
  type GuiPluginOptions,
} from "./ui/gui/gui-plugin.js";
export {
  createGuiServer,
  GuiServer,
  type GuiServerOptions,
  type GuiSkillItem,
  type GuiStateSnapshot,
  type GuiToolSummary,
  type PendingApprovalItem,
  type PendingInteractiveUIItem,
  type PendingQuestionItem,
  parseInteractiveUIResponse,
} from "./ui/gui/server.js";
export {
  type AnsiStyler,
  ansi,
  createAnsi,
  displayWidth,
  horizontalRule,
  padEndDisplayWidth,
  stripAnsi,
  truncateDisplayWidth,
  truncateInline,
} from "./ui/tui/ansi.js";
export {
  type ActiveAtMention,
  extractActiveAtMention,
  type FileMentionItem,
  type FileMentionResult,
  getAtFileSuggestions,
  invalidateFileHintsCache,
  searchWorkspaceMentions,
  type WorkspacePathEntry,
} from "./ui/tui/file-hints.js";
export {
  formatInlineMarkdown,
  renderTerminalMarkdown,
  type StreamingMarkdownOptions,
  StreamingMarkdownRenderer,
} from "./ui/tui/markdown.js";
export {
  createSlashCompleter,
  formatSlashHintLines,
  getSlashSuggestions,
  resolveSlashEnterAction,
  type SlashEnterResolution,
  type SlashSuggestion,
  type SlashSuggestionResult,
} from "./ui/tui/slash-hints.js";
export {
  defaultTuiPlugin,
  TuiFrontendAdapter,
  type TuiFrontendOptions,
} from "./ui/tui/tui-plugin.js";
