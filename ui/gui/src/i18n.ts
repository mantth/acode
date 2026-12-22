import type { Locale, MemoryScope, PermissionMode, ThinkingLevel, ToolCallTally } from "./types";

export interface StarterPromptItem {
  id: string;
  title: string;
  subtitle: string;
  prompt: string;
}

export interface GuiMessages {
  documentTitle: string;
  topbar: {
    toggleSidebar: string;
    toggleInspector: string;
    connected: string;
    reconnecting: string;
    loadingSession: string;
    themeAriaLabel: string;
    themeLight: string;
    themeDark: string;
    themeSystem: string;
    languageAriaLabel: string;
    switchToEn: string;
    switchToZh: string;
    switchWorkspaceTitle: string;
    workspaceModalTitle: string;
    recentWorkspaces: string;
    noRecentWorkspaces: string;
    openFolderLabel: string;
    openFolderPlaceholder: string;
    openFolderBtn: string;
    browseFolderBtn: string;
    parentFolderBtn: string;
    selectCurrentFolderBtn: string;
    noSubfolders: string;
    switchingWorkspace: string;
    cannotSwitchWhileRunning: string;
    openSettings: string;
  };
  common: {
    dismiss: string;
    done: string;
    unknownCommand: string;
    save: string;
    copy: string;
    copied: string;
  };
  compact: {
    compactingProgress: string;
    autoCompactingProgress: string;
    compacted: (count: number, consolidatedMemories?: number) => string;
    nothingNeeded: string;
  };
  sidebar: {
    ariaLabel: string;
    newSession: string;
    newWorktreeSession: string;
    addProject: string;
    tabSessions: string;
    tabSkills: string;
    tabMemory: string;
    tabMcp: string;
    projectCount: (projects: number, sessions: number) => string;
    runningBadge: (n: number) => string;
    approvalWaitingBadge: (n: number) => string;
    newSessionInProjectTitle: (name: string) => string;
    newWorktreeInProjectTitle: (name: string) => string;
    expandProjectTitle: string;
    collapseProjectTitle: string;
    sessionCount: (n: number) => string;
    forkTitle: string;
    fork: string;
    noSessions: string;
    untitledSession: string;
    msgsCount: (n: number) => string;
    hideSessionTitle: string;
    restoreHiddenSessions: (n: number) => string;
    trashLabel: (n: number) => string;
    trashCount: (n: number) => string;
    trashEmpty: string;
    backToSessions: string;
    restoreSessionTitle: string;
    restoreSession: string;
    restoreAllSessions: string;
    emptyTrashTitle: string;
    confirmEmptyTrashTitle: string;
    confirmEmptyTrash: (count: number) => string;
    confirmEmptyTrashBtn: string;
    deleteSessionTitle: string;
    confirmDeleteSession: (title: string) => string;
    deleteProjectTitle: (name: string) => string;
    cannotDeleteLastProject: string;
    confirmDeleteProjectTitle: string;
    confirmDeleteProjectBody: (name: string, sessionCount: number) => string;
    confirmDeleteProjectNote: string;
    confirmDeleteBtn: string;
    confirmDeleteSessionBtn: string;
    cancelBtn: string;
    deleting: string;
    skillsDiscovered: (n: number) => string;
    reload: string;
    noSkills: string;
    pinned: string;
    pin: string;
    filesCount: (n: number) => string;
    searchMemoriesPlaceholder: string;
    memoryNotePlaceholder: string;
    memoryScopeLabels: Record<MemoryScope, string>;
    noMemories: string;
    deleteMemoryTitle: string;
    viewMemoryFull: string;
    memoryDetailTitle: string;
    copyBtn: string;
    copiedBtn: string;
    closeBtn: string;
    importanceLabel: (level: number) => string;
    memoryCategoryLabels: Record<
      "general" | "architecture" | "decision" | "preference" | "todo" | "note",
      string
    >;
    memoryCategoryFieldLabel: string;
    memoryScopeFieldLabel: string;
    memoryFilterAllScopes: string;
    memoryFilterAllCategories: string;
    memoryFilterScopeAria: string;
    memoryFilterCategoryAria: string;
    memoryFilterEmpty: string;
    memoryFilterReset: string;
    memoryFilteredCount: (shown: number, total: number) => string;
    reorganizeMemoriesTitle: string;
    reorganizingMemories: string;
    reorganizedMemoriesSummary: (
      inspected: number,
      merged: number,
      updated: number,
      deleted: number,
    ) => string;
    reorganizedMemoriesClean: (inspected: number) => string;
    serversCount: (n: number) => string;
    noMcpServers: string;
    mcpConnected: string;
    mcpError: string;
    mcpReconnectAllTitle: string;
    mcpReconnectServerTitle: string;
    mcpReconnecting: string;
    toolsCount: (n: number) => string;
  };
  messageList: {
    welcomeSubtitlePrefix: string;
    welcomeSubtitleSuffix: string;
    starterPrompts: StarterPromptItem[];
    assistantFallback: string;
    tokensInOut: (input: string, output: string) => string;
    cacheHitBadge: (rate: string) => string;
    cacheHitTooltip: (cached: string, totalPrompt: string, write?: string) => string;
    tokenSpeedTooltip: (output: string, seconds: string, speed: string) => string;
    streaming: string;
    thinkingStreaming: string;
    thoughtProcess: string;
    msgTimestamp: (time: string) => string;
    agentWorking: string;
    agentThinking: string;
    toolTruncated: string;
    toolRunning: string;
    toolError: string;
    toolArguments: string;
    toolOutput: string;
    toolFullArtifact: (path: string) => string;
    toolEmptyOutput: string;
    toolProcessSummary: (calls: ToolCallTally[], errorCount: number) => string;
    stepSummary: string;
    toolCallCountOne: (count: number) => string;
    toolCallCountMany: (count: number) => string;
    earlierStepsHidden: (n: number) => string;
    transcriptAria: string;
    subAgentPrefix: string;
    subAgentRunning: string;
    subAgentDone: string;
    inspect: string;
    approvalRequired: (toolName: string) => string;
    allowOnce: string;
    allowSession: string;
    allowAndWhitelistDir: string;
    deny: string;
    breakerTitle: string;
    breakerContinue: string;
    breakerTerminate: string;
    breakerDetails: string;
    breakerContinuePrompt: string;
    breakerStats: (steps: number, toolCalls: number, toolErrors: number) => string;
    breakerReason: (reason: string, limit: number) => { badge: string; description: string };
    questionTitle: string;
    questionFreeformPlaceholder: string;
    questionSubmit: string;
    questionSkip: string;
    steerPendingBadge: string;
    steerAppliedBadge: string;
    bgCallbackCompleted: (taskId: string) => string;
    bgCallbackFailed: (taskId: string, code: number | null, signal: string | null) => string;
    bgCallbackToggleTitle: string;
    steerPendingHint: string;
    questionHintFreeform: string;
    questionHintOptions: string;
    commandOutput: string;
    commandRunning: string;
    commandRunningHint: string;
    commandError: string;
    loadOlderHistoryTitle: string;
    loadingOlderHistory: string;
    interactiveUiAwaitingInput: string;
    interactiveUiSubmitted: string;
    interactiveUiDismissed: string;
    interactiveUiCollapse: string;
    interactiveUiExpand: string;
    interactiveUiViewSource: string;
    interactiveUiPreview: string;
    interactiveUiOpenModal: string;
    interactiveUiDismiss: string;
    interactiveUiPendingHint: string;
  };
  composer: {
    slashPaletteAria: string;
    commandsCount: (n: number) => string;
    slashPaletteHint: string;
    mentionPaletteAria: string;
    mentionsCount: (n: number) => string;
    mentionPaletteHint: string;
    mentionNoMatches: string;
    placeholderRunning: string;
    placeholderIdle: string;
    activeModelAria: string;
    remoteTag: string;
    refreshRemoteModelsTitle: string;
    thinkingLevelAria: string;
    thinkingPrefix: string;
    thinkingLabels: Record<ThinkingLevel, string>;
    permissionModeAria: string;
    permissionModePrefix: string;
    permissionModeLabels: Record<PermissionMode, string>;
    permissionModeTitles: Record<PermissionMode, string>;
    steer: string;
    followUp: string;
    stop: string;
    send: string;
    attachImageTitle: string;
    attachFileTitle: string;
    mentionFileTitle: string;
    removeImageTitle: string;
    removeAttachmentTitle: string;
    imageAttachmentAlt: string;
    fileTooLargeNotice: (names: string, maxMb: number) => string;
    contextUsageTooltip: (pct: string, used: string, limit: string) => string;
    contextUsageAria: (pct: string) => string;
  };
  inspector: {
    ariaLabel: string;
    contextAndUsage: string;
    compacting: string;
    compact: string;
    provider: string;
    messages: string;
    role: string;
    inputTokens: string;
    outputTokens: string;
    cacheHitRate: string;
    cacheHitSummaryTooltip: (
      latestRate: string,
      sessionRate: string,
      cached: string,
      total: string,
    ) => string;
    backToParent: string;
    tasks: (done: number, total: number) => string;
    noTasks: string;
    backgroundTasks: (running: number, total: number) => string;
    noBackgroundTasks: string;
    bgStatusRunning: string;
    bgStatusCompleted: string;
    bgStatusFailed: (code: number | null, signal: string | null) => string;
    bgStopTitle: string;
    bgLogsToggleTitle: string;
    bgLogsRefreshTitle: string;
    bgNoOutput: string;
    subAgents: (n: number) => string;
    noSubAgents: string;
    tools: (n: number) => string;
    toolCategoryLabel: (category: string) => string;
    toolGroupLabel: (group: string) => string;
    worktreeHeading: string;
    worktreeBranch: string;
    worktreeBase: string;
    worktreeDirtyFiles: (n: number) => string;
    worktreeAheadCommits: (n: number) => string;
    worktreeClean: string;
    worktreeMergeBtn: string;
    worktreeMergeAndCleanBtn: string;
    worktreeRemoveBtn: string;
    worktreeRemoveConfirmTitle: string;
    worktreeRemoveConfirmBtn: string;
    worktreeConfirmRemove: (branch: string) => string;
    worktreeMergedNotice: (branch: string, target: string) => string;
    externalWhitelistHeading: (n: number) => string;
    externalWhitelistPlaceholder: string;
    externalWhitelistAddTitle: string;
    externalWhitelistRemoveTitle: string;
    externalWhitelistEmpty: string;
    externalWhitelistScopeHint: string;
    tabOverview: string;
    tabFiles: string;
    tabDiff: string;
    tabTerminal: string;
    filesRefreshTitle: string;
    filesParentTitle: string;
    filesEmptyDir: string;
    filesSelectHint: string;
    filesBinaryHint: string;
    filesTruncatedHint: string;
    diffRefreshTitle: string;
    diffModeSplitTitle: string;
    diffModeUnifiedTitle: string;
    diffNotGitRepo: string;
    diffNoChanges: string;
    diffEmptySelection: string;
    resizeHandleTitle: string;
    terminalPlaceholder: string;
    terminalRunTitle: string;
    terminalClearTitle: string;
    terminalRestartTitle: string;
    terminalEmptyHint: string;
    checkpoints: (n: number) => string;
    noCheckpoints: string;
    undoLatest: string;
    clearCheckpoints: string;
    clearCheckpointTitle: string;
    rollbackToHere: string;
    checkpointFilesCount: (n: number) => string;
    jumpRailAria: string;
    jumpToTurn: (index: number) => string;
    openSubAgentTitle: string;
  };
}

const EN_MESSAGES: GuiMessages = {
  documentTitle: "acode — A Lightweight Coding Agent",
  topbar: {
    toggleSidebar: "Toggle left sidebar",
    toggleInspector: "Toggle right inspector",
    connected: "Connected",
    reconnecting: "Reconnecting...",
    loadingSession: "Loading session...",
    themeAriaLabel: "Theme preference",
    themeLight: "Light theme",
    themeDark: "Dark theme",
    themeSystem: "System theme",
    languageAriaLabel: "Interface language",
    switchToEn: "Switch to English",
    switchToZh: "Switch to Chinese (中文)",
    switchWorkspaceTitle: "Switch project workspace",
    workspaceModalTitle: "Switch Project",
    recentWorkspaces: "Recent Projects",
    noRecentWorkspaces: "No recent projects.",
    openFolderLabel: "Open Directory",
    openFolderPlaceholder: "/path/to/project or ~/project",
    openFolderBtn: "Open",
    browseFolderBtn: "Browse",
    parentFolderBtn: "Up (..)",
    selectCurrentFolderBtn: "Use This Folder",
    noSubfolders: "No subdirectories.",
    switchingWorkspace: "Switching...",
    cannotSwitchWhileRunning: "Stop the running task before switching projects.",
    openSettings: "Settings",
  },
  common: {
    dismiss: "Dismiss",
    done: "Done.",
    unknownCommand: "Unknown command.",
    save: "Save",
    copy: "Copy",
    copied: "Copied",
  },
  compact: {
    compactingProgress: "Compacting conversation context...",
    autoCompactingProgress: "Auto-compacting conversation context...",
    compacted: (count, consolidated) => {
      const memNote =
        consolidated && consolidated > 0 ? ` (+${consolidated} durable memories consolidated)` : "";
      return `Compacted ${count} entries${memNote}.`;
    },
    nothingNeeded: "Nothing needed compaction yet.",
  },
  sidebar: {
    ariaLabel: "Workspace sidebar",
    newSession: "New Session",
    newWorktreeSession: "Worktree",
    addProject: "Open Project",
    tabSessions: "Projects",
    tabSkills: "Skills",
    tabMemory: "Memory",
    tabMcp: "MCP",
    projectCount: (p, s) => `${p} projects · ${s} sessions`,
    runningBadge: (n) => `${n} running`,
    approvalWaitingBadge: (n) => `${n} approval`,
    newSessionInProjectTitle: (name) => `New session in ${name}`,
    newWorktreeInProjectTitle: (name) => `New isolated git worktree session in ${name}`,
    expandProjectTitle: "Expand project sessions",
    collapseProjectTitle: "Collapse project sessions",
    sessionCount: (n) => `${n} sessions`,
    forkTitle: "Fork active session",
    fork: "Fork",
    noSessions: "No sessions yet.",
    untitledSession: "Untitled session",
    msgsCount: (n) => `${n} msgs`,
    hideSessionTitle: "Move to Trash (does not delete session)",
    restoreHiddenSessions: (n) => `Show ${n} hidden`,
    trashLabel: (n) => `Trash (${n})`,
    trashCount: (n) => `${n} in trash`,
    trashEmpty: "Trash is empty.",
    backToSessions: "Back",
    restoreSessionTitle: "Restore session to sidebar",
    restoreSession: "Restore",
    restoreAllSessions: "Restore all",
    emptyTrashTitle: "Empty trash (permanently delete all)",
    confirmEmptyTrashTitle: "Empty Trash",
    confirmEmptyTrash: (count) =>
      `Permanently delete all ${count} session${count === 1 ? "" : "s"} in trash? This removes their logs and cannot be undone.`,
    confirmEmptyTrashBtn: "Empty Trash",
    deleteSessionTitle: "Permanently delete session",
    confirmDeleteSession: (title) =>
      `Permanently delete session "${title}"? This removes its logs and cannot be undone.`,
    deleteProjectTitle: (name) => `Delete project "${name}" and its sessions`,
    cannotDeleteLastProject: "Cannot delete the only active project",
    confirmDeleteProjectTitle: "Delete Project",
    confirmDeleteProjectBody: (name, sessionCount) =>
      `Delete project "${name}" and cascade-delete all ${sessionCount} session(s) under it?`,
    confirmDeleteProjectNote:
      "This removes acode's project record, session logs, and project memories. Your source code files on disk will NOT be deleted.",
    confirmDeleteBtn: "Delete Project & Sessions",
    confirmDeleteSessionBtn: "Delete Session",
    cancelBtn: "Cancel",
    deleting: "Deleting...",
    skillsDiscovered: (n) => `${n} discovered`,
    reload: "Reload",
    noSkills: "No skills found in workspace or global skill directories.",
    pinned: "Pinned",
    pin: "Pin",
    filesCount: (n) => `${n} files`,
    searchMemoriesPlaceholder: "Search memories...",
    memoryNotePlaceholder: "Save a persistent note (L1 session / L2 workspace / L3 global)...",
    memoryScopeLabels: {
      session: "L1 Session",
      workspace: "L2 Workspace",
      global: "L3 Global",
    },
    noMemories: "No memories found.",
    deleteMemoryTitle: "Delete memory",
    viewMemoryFull: "View full",
    memoryDetailTitle: "Memory",
    copyBtn: "Copy",
    copiedBtn: "Copied",
    closeBtn: "Close",
    importanceLabel: (level: number) => `importance ${level}/5`,
    memoryCategoryLabels: {
      general: "general",
      architecture: "architecture",
      decision: "decision",
      preference: "preference",
      todo: "todo",
      note: "note",
    },
    memoryCategoryFieldLabel: "Category",
    memoryScopeFieldLabel: "Scope",
    memoryFilterAllScopes: "All scopes",
    memoryFilterAllCategories: "All types",
    memoryFilterScopeAria: "Filter memories by scope",
    memoryFilterCategoryAria: "Filter memories by type",
    memoryFilterEmpty: "No memories match the selected filter.",
    memoryFilterReset: "Reset",
    memoryFilteredCount: (shown, total) => `${shown} / ${total}`,
    reorganizeMemoriesTitle: "Reorganize & prune memories (merge duplicates, remove outdated)",
    reorganizingMemories: "Reorganizing memories...",
    reorganizedMemoriesSummary: (inspected, merged, updated, deleted) =>
      `Reorganized ${inspected} memories: ${merged} merged, ${updated} updated, ${deleted} removed.`,
    reorganizedMemoriesClean: (inspected) =>
      `Inspected ${inspected} memories — already clean, no changes needed.`,
    serversCount: (n) => `${n} servers`,
    noMcpServers: "No MCP servers configured.",
    mcpConnected: "Connected",
    mcpError: "Error",
    mcpReconnectAllTitle: "Reconnect / refresh all MCP servers",
    mcpReconnectServerTitle: "Reconnect / refresh this MCP server",
    mcpReconnecting: "Reconnecting...",
    toolsCount: (n) => `${n} tools`,
  },
  messageList: {
    welcomeSubtitlePrefix: "A Lightweight Coding Agent — type a task or press ",
    welcomeSubtitleSuffix: " for commands.",
    starterPrompts: [
      {
        id: "explore",
        title: "Explore workspace",
        subtitle: "Summarize architecture and key modules",
        prompt:
          "Inspect this workspace and summarize its architecture, entry points, and key modules.",
      },
      {
        id: "diagnostics",
        title: "Run diagnostics",
        subtitle: "Check git status and test suite health",
        prompt: "Check the current git status and run tests to verify everything is healthy.",
      },
      {
        id: "plan",
        title: "Plan a change",
        subtitle: "Draft an implementation plan before editing",
        prompt: "Help me review recent changes and plan the next engineering milestone.",
      },
    ],
    assistantFallback: "assistant",
    tokensInOut: (input, output) => `${input} in · ${output} out`,
    cacheHitBadge: (rate) => `cache ${rate}`,
    cacheHitTooltip: (cached, totalPrompt, write) =>
      write
        ? `Turn prompt cache hit: ${cached} / ${totalPrompt} input tokens (cache write: ${write})`
        : `Turn prompt cache hit: ${cached} / ${totalPrompt} input tokens`,
    tokenSpeedTooltip: (output, seconds, speed) =>
      `Turn output speed: ${output} output tokens in ${seconds}s (${speed})`,
    streaming: "streaming",
    thinkingStreaming: "Thinking...",
    thoughtProcess: "Thought process",
    msgTimestamp: (time) => time,
    agentWorking: "Working",
    agentThinking: "Thinking",
    toolTruncated: "truncated",
    toolRunning: "running",
    toolError: "error",
    toolArguments: "Arguments",
    toolOutput: "Output",
    toolFullArtifact: (path) => ` (full artifact: ${path})`,
    toolEmptyOutput: "(empty output)",
    toolProcessSummary: (calls, errorCount) => {
      const parts = calls.map((c) => `${c.count} ${c.name}`);
      const errs = errorCount > 0 ? `${errorCount} failed` : "";
      return [...parts, errs].filter(Boolean).join("  ");
    },
    stepSummary: "Process step",
    toolCallCountOne: (count) => `${count} tool call`,
    toolCallCountMany: (count) => `${count} tool calls`,
    earlierStepsHidden: (n) => `${n} earlier items hidden (click to show all)`,
    transcriptAria: "Conversation transcript",
    subAgentPrefix: "Sub-Agent:",
    subAgentRunning: "running",
    subAgentDone: "done",
    inspect: "Inspect",
    approvalRequired: (toolName) => `Approval Required: ${toolName}`,
    allowOnce: "Allow Once",
    allowSession: "Allow for Session",
    allowAndWhitelistDir: "Allow & add external path to temporary whitelist",
    deny: "Deny",
    breakerTitle: "Turn Paused (Circuit Breaker)",
    breakerContinue: "Continue",
    breakerTerminate: "Terminate",
    breakerDetails: "Checkpoint details",
    breakerContinuePrompt: "Continue from the progress checkpoint and finish the remaining work.",
    breakerStats: (steps, toolCalls, toolErrors) =>
      `${steps} step${steps === 1 ? "" : "s"} · ${toolCalls} tool call${toolCalls === 1 ? "" : "s"}${toolErrors > 0 ? ` · ${toolErrors} error${toolErrors === 1 ? "" : "s"}` : ""}`,
    breakerReason: (reason, limit) => {
      const secs = Math.max(1, Math.round(limit / 1000));
      switch (reason) {
        case "max-inner-steps":
          return {
            badge: "Max Steps",
            description: `Reached the configured limit of ${limit} reasoning step(s) in a single turn.`,
          };
        case "max-tool-calls":
          return {
            badge: "Max Tool Calls",
            description: `Reached the configured limit of ${limit} tool call(s) in a single turn.`,
          };
        case "tool-error-circuit-breaker":
          return {
            badge: "Tool Errors",
            description: `Stopped after ${limit} consecutive tool execution failure(s).`,
          };
        case "repeated-tool-results":
          return {
            badge: "Repeated Tool",
            description: `Stopped after repeating the same read-only tool call with an unchanged result ${limit} time(s).`,
          };
        case "turn-timeout":
          return {
            badge: "Turn Timeout",
            description: `Turn exceeded the ${secs}s wall-clock timeout.`,
          };
        case "llm-idle-timeout":
          return {
            badge: "LLM Idle Timeout",
            description: `Model stream stopped producing events for ${secs}s.`,
          };
        case "output-truncated":
          return {
            badge: "Output Truncated",
            description: `Model output hit the length limit ${limit} consecutive time(s).`,
          };
        case "empty-model-response":
          return {
            badge: "Empty Response",
            description: `Model returned an empty response${limit > 0 ? ` after ${limit} recovery retry attempt(s)` : ""}.`,
          };
        default:
          return {
            badge: reason || "Paused",
            description: `Turn was automatically paused (${reason || "circuit breaker"}).`,
          };
      }
    },
    questionTitle: "Question from the agent",
    questionFreeformPlaceholder: "Type a custom answer...",
    questionSubmit: "Send answer",
    questionSkip: "Skip",
    steerPendingBadge: "Steer · Queued",
    steerAppliedBadge: "Steer · Applied",
    bgCallbackCompleted: (taskId) => `Background task ${taskId} completed`,
    bgCallbackFailed: (taskId, code, signal) =>
      signal
        ? `Background task ${taskId} failed (${signal})`
        : `Background task ${taskId} failed (exit ${code ?? "?"})`,
    bgCallbackToggleTitle: "Click to expand or collapse callback details",
    steerPendingHint: "Waiting for current step to finish",
    questionHintFreeform: "Pick an option or type your own answer",
    questionHintOptions: "Pick one of the options to continue",
    commandOutput: "command output",
    commandRunning: "running",
    commandRunningHint: "Running command...",
    commandError: "failed",
    loadOlderHistoryTitle: "Load older messages",
    loadingOlderHistory: "Loading older messages...",
    interactiveUiAwaitingInput: "Waiting for input",
    interactiveUiSubmitted: "Submitted",
    interactiveUiDismissed: "Dismissed",
    interactiveUiCollapse: "Collapse widget",
    interactiveUiExpand: "Expand widget",
    interactiveUiViewSource: "View HTML source",
    interactiveUiPreview: "Show interactive preview",
    interactiveUiOpenModal: "Expand to full view",
    interactiveUiDismiss: "Dismiss",
    interactiveUiPendingHint: "Complete the interactive view above to continue, or dismiss.",
  },
  composer: {
    slashPaletteAria: "Slash command suggestions",
    commandsCount: (n) => `Commands (${n})`,
    slashPaletteHint: "Tab to complete · Esc to hide",
    mentionPaletteAria: "Workspace file and folder mentions",
    mentionsCount: (n) => `Files & folders (${n})`,
    mentionPaletteHint: "Tab / Enter to insert · Esc to hide",
    mentionNoMatches: "No matching files or folders",
    placeholderRunning: "Type to steer or queue a follow-up...",
    placeholderIdle: "Ask acode anything, type @ for files/folders, or / for commands...",
    activeModelAria: "Active model",
    remoteTag: " (remote)",
    refreshRemoteModelsTitle: "Refresh remote models from provider API",
    thinkingLevelAria: "Thinking level",
    thinkingPrefix: "Thinking:",
    thinkingLabels: {
      off: "off",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    permissionModeAria: "Permission mode",
    permissionModePrefix: "Mode:",
    permissionModeLabels: {
      default: "default",
      "read-only": "read-only",
      "auto-edit": "auto-edit",
      "full-auto": "full-auto",
    },
    permissionModeTitles: {
      default: "Ask before writes, shell execution, network, and MCP",
      "read-only": "Allow workspace reads & read-only commands; deny writes/exec/network/MCP",
      "auto-edit": "Auto-approve workspace file edits; ask for shell/network/MCP",
      "full-auto": "Auto-approve all tool calls without prompts",
    },
    steer: "Steer",
    followUp: "Follow-up",
    stop: "Stop",
    send: "Send",
    attachImageTitle: "Attach image (or paste from clipboard)",
    attachFileTitle: "Upload local files or images (or paste / drag & drop)",
    mentionFileTitle: "Reference workspace file or folder (@)",
    removeImageTitle: "Remove image",
    removeAttachmentTitle: "Remove attachment",
    imageAttachmentAlt: "Attached image",
    fileTooLargeNotice: (names, maxMb) => `Skipped files larger than ${maxMb} MB: ${names}`,
    contextUsageTooltip: (pct, used, limit) => `Context usage: ${pct} (${used} / ${limit} tokens)`,
    contextUsageAria: (pct) => `Context usage ${pct}`,
  },
  inspector: {
    ariaLabel: "Session inspector",
    contextAndUsage: "Context & Usage",
    compacting: "Compacting...",
    compact: "Compact",
    provider: "Provider",
    messages: "Messages",
    role: "Role",
    inputTokens: "Input Tokens",
    outputTokens: "Output Tokens",
    cacheHitRate: "Cache Hit",
    cacheHitSummaryTooltip: (latestRate, sessionRate, cached, total) =>
      `Latest turn: ${latestRate} · Session avg: ${sessionRate} (${cached} / ${total} prompt tokens)`,
    backToParent: "Back to Parent Session",
    tasks: (done, total) => `Tasks (${done}/${total})`,
    noTasks: "No active tasks yet.",
    backgroundTasks: (running, total) =>
      running > 0
        ? `Background Tasks (${running} running / ${total})`
        : `Background Tasks (${total})`,
    noBackgroundTasks: "No background tasks in this session.",
    bgStatusRunning: "running",
    bgStatusCompleted: "done",
    bgStatusFailed: (code, signal) => (signal ? `failed (${signal})` : `failed (${code ?? "?"})`),
    bgStopTitle: "Stop background task",
    bgLogsToggleTitle: "Toggle task output",
    bgLogsRefreshTitle: "Refresh output",
    bgNoOutput: "(no output yet)",
    subAgents: (n) => `Sub-Agents (${n})`,
    noSubAgents: "No child sub-agents in this session yet.",
    tools: (n) => `Tools (${n})`,
    toolCategoryLabel: (category) => category,
    toolGroupLabel: (group) => {
      const map: Record<string, string> = {
        filesystem: "Files",
        shell: "Terminal",
        agent: "Agents & Tasks",
        memory: "Memory",
        skills: "Skills",
        quality: "Checks & Trace",
        web: "Web",
        interaction: "Interaction",
        mcp: "MCP",
        plugin: "Plugins",
      };
      return map[group] ?? group;
    },
    worktreeHeading: "Git Worktree Isolation",
    worktreeBranch: "Branch",
    worktreeBase: "Base",
    worktreeDirtyFiles: (n) => `${n} changed`,
    worktreeAheadCommits: (n) => `${n} ahead`,
    worktreeClean: "Clean working tree",
    worktreeMergeBtn: "Merge",
    worktreeMergeAndCleanBtn: "Merge & Remove",
    worktreeRemoveBtn: "Remove",
    worktreeRemoveConfirmTitle: "Remove Worktree",
    worktreeRemoveConfirmBtn: "Remove Worktree",
    worktreeConfirmRemove: (branch) =>
      `Remove git worktree for branch "${branch}"? Uncommitted changes in the worktree directory will be discarded.`,
    worktreeMergedNotice: (branch, target) => `Merged "${branch}" into "${target}".`,
    externalWhitelistHeading: (n) => `Temporary External Access (${n})`,
    externalWhitelistPlaceholder: "/path/to/external/dir or ~/file",
    externalWhitelistAddTitle:
      "Allow built-in file tools read/write; shell stays read-only. Cleared on restart.",
    externalWhitelistRemoveTitle: "Revoke temporary access",
    externalWhitelistEmpty:
      "No temporary external paths. These are in-memory only and reset on restart.",
    externalWhitelistScopeHint:
      "Built-in file tools get read/write; shell (bash) stays read-only. Lost on restart. For permanent access edit permissions.allowedExternalRoots; for shell writes use sandbox.extraWritablePaths.",
    tabOverview: "Overview",
    tabFiles: "Files",
    tabDiff: "Git Diff",
    tabTerminal: "Terminal",
    filesRefreshTitle: "Refresh files",
    filesParentTitle: "Parent directory",
    filesEmptyDir: "Directory is empty.",
    filesSelectHint: "Select a file to preview.",
    filesBinaryHint: "Binary file preview is not supported.",
    filesTruncatedHint: "File truncated at 512 KB.",
    diffRefreshTitle: "Refresh git diff",
    diffModeSplitTitle: "Switch to split diff",
    diffModeUnifiedTitle: "Switch to unified diff",
    diffNotGitRepo: "Current workspace is not a git repository.",
    diffNoChanges: "No uncommitted changes.",
    diffEmptySelection: "No diff output for this file.",
    resizeHandleTitle: "Drag to resize panel (double-click to reset)",
    terminalPlaceholder: "Run shell command in workspace...",
    terminalRunTitle: "Run command",
    terminalClearTitle: "Clear terminal output",
    terminalRestartTitle: "Restart terminal shell",
    terminalEmptyHint: "Run commands in the active workspace.",
    checkpoints: (n) => `Checkpoints (${n})`,
    noCheckpoints: "No file checkpoints in this session yet.",
    undoLatest: "Undo latest",
    clearCheckpoints: "Clear",
    clearCheckpointTitle: "Remove checkpoint (keep files)",
    rollbackToHere: "Rollback to before this change",
    checkpointFilesCount: (n) => `${n} ${n === 1 ? "file" : "files"}`,
    jumpRailAria: "Quick jump between turns",
    jumpToTurn: (index) => `Jump to turn #${index}`,
    openSubAgentTitle: "Open linked sub-agent session",
  },
};

const ZH_MESSAGES: GuiMessages = {
  documentTitle: "acode — 轻量编码智能体",
  topbar: {
    toggleSidebar: "切换左侧边栏",
    toggleInspector: "切换右侧检查面板",
    connected: "已连接",
    reconnecting: "重新连接中...",
    loadingSession: "正在加载会话...",
    themeAriaLabel: "主题外观",
    themeLight: "浅色主题",
    themeDark: "深色主题",
    themeSystem: "跟随系统",
    languageAriaLabel: "界面语言",
    switchToEn: "切换为英文 (English)",
    switchToZh: "切换为中文",
    switchWorkspaceTitle: "切换项目工作区",
    workspaceModalTitle: "切换项目",
    recentWorkspaces: "最近打开的项目",
    noRecentWorkspaces: "暂无历史项目。",
    openFolderLabel: "打开目录",
    openFolderPlaceholder: "/path/to/project 或 ~/project",
    openFolderBtn: "打开",
    browseFolderBtn: "浏览",
    parentFolderBtn: "上一级 (..)",
    selectCurrentFolderBtn: "选择当前目录",
    noSubfolders: "当前目录下没有子文件夹。",
    switchingWorkspace: "切换中...",
    cannotSwitchWhileRunning: "请先等待或停止当前任务，再切换项目。",
    openSettings: "设置",
  },
  common: {
    dismiss: "关闭",
    done: "已完成。",
    unknownCommand: "未知命令。",
    save: "保存",
    copy: "复制",
    copied: "已复制",
  },
  compact: {
    compactingProgress: "正在压缩对话上下文，请稍候...",
    autoCompactingProgress: "正在自动压缩对话上下文...",
    compacted: (count, consolidated) => {
      const memNote =
        consolidated && consolidated > 0 ? `（已沉淀 ${consolidated} 条长期记忆）` : "";
      return `已压缩 ${count} 条记录${memNote}。`;
    },
    nothingNeeded: "当前上下文暂无需压缩。",
  },
  sidebar: {
    ariaLabel: "工作区侧边栏",
    newSession: "新建会话",
    newWorktreeSession: "Worktree",
    addProject: "打开项目",
    tabSessions: "项目",
    tabSkills: "技能",
    tabMemory: "记忆",
    tabMcp: "MCP",
    projectCount: (p, s) => `${p} 项目 · ${s} 会话`,
    runningBadge: (n) => `${n} 运行中`,
    approvalWaitingBadge: (n) => `${n} 待审批`,
    newSessionInProjectTitle: (name) => `在 ${name} 中新建会话`,
    newWorktreeInProjectTitle: (name) => `在 ${name} 中新建独立 git worktree 会话`,
    expandProjectTitle: "展开项目会话",
    collapseProjectTitle: "折叠项目会话",
    sessionCount: (n) => `${n} 会话`,
    forkTitle: "派生当前会话",
    fork: "派生",
    noSessions: "暂无会话。",
    untitledSession: "未命名会话",
    msgsCount: (n) => `${n} 条`,
    hideSessionTitle: "移入回收站（不会删除会话数据）",
    restoreHiddenSessions: (n) => `恢复 (${n})`,
    trashLabel: (n) => `回收站 (${n})`,
    trashCount: (n) => `回收站 (${n})`,
    trashEmpty: "回收站为空。",
    backToSessions: "返回",
    restoreSessionTitle: "恢复会话到侧栏",
    restoreSession: "恢复",
    restoreAllSessions: "全部恢复",
    emptyTrashTitle: "清空回收站（全部物理删除）",
    confirmEmptyTrashTitle: "清空回收站",
    confirmEmptyTrash: (count) =>
      `确定要物理删除回收站中的全部 ${count} 个会话吗？该操作将清除日志与记录且无法恢复。`,
    confirmEmptyTrashBtn: "清空回收站",
    deleteSessionTitle: "物理删除会话（不可恢复）",
    confirmDeleteSession: (title) =>
      `确定要物理删除会话「${title}」吗？该操作将清除日志与记录且无法恢复。`,
    deleteProjectTitle: (name) => `删除项目「${name}」及其全部会话`,
    cannotDeleteLastProject: "无法删除唯一打开的项目",
    confirmDeleteProjectTitle: "确认删除项目",
    confirmDeleteProjectBody: (name, sessionCount) =>
      `确定要删除项目「${name}」吗？将默认级联删除其下的全部 ${sessionCount} 个会话及日志记录。`,
    confirmDeleteProjectNote:
      "仅清除 acode 中的项目记录、会话日志与项目记忆，不会删除你本地磁盘上的源代码文件。",
    confirmDeleteBtn: "确认删除项目与会话",
    confirmDeleteSessionBtn: "删除会话",
    cancelBtn: "取消",
    deleting: "删除中...",
    skillsDiscovered: (n) => `已发现 ${n} 个`,
    reload: "重载",
    noSkills: "工作区或全局技能目录中未发现技能。",
    pinned: "已固定",
    pin: "固定",
    filesCount: (n) => `${n} 个文件`,
    searchMemoriesPlaceholder: "搜索记忆...",
    memoryNotePlaceholder: "保存持久化笔记（L1 会话 / L2 工作区 / L3 全局）...",
    memoryScopeLabels: {
      session: "L1 会话",
      workspace: "L2 工作区",
      global: "L3 全局",
    },
    noMemories: "未找到记忆。",
    deleteMemoryTitle: "删除记忆",
    viewMemoryFull: "查看完整内容",
    memoryDetailTitle: "记忆详情",
    copyBtn: "复制",
    copiedBtn: "已复制",
    closeBtn: "关闭",
    importanceLabel: (level: number) => `重要度 ${level}/5`,
    memoryCategoryLabels: {
      general: "通用",
      architecture: "架构",
      decision: "决策",
      preference: "偏好",
      todo: "待办",
      note: "备注",
    },
    memoryCategoryFieldLabel: "分类",
    memoryScopeFieldLabel: "范围",
    memoryFilterAllScopes: "全部范围",
    memoryFilterAllCategories: "全部类型",
    memoryFilterScopeAria: "按范围筛选记忆",
    memoryFilterCategoryAria: "按类型筛选记忆",
    memoryFilterEmpty: "当前筛选条件下没有匹配的记忆。",
    memoryFilterReset: "重置",
    memoryFilteredCount: (shown, total) => `${shown} / ${total}`,
    reorganizeMemoriesTitle: "智能重整记忆（合并碎片、重写陈旧、清理无价值条目）",
    reorganizingMemories: "正在重整记忆，请稍候...",
    reorganizedMemoriesSummary: (inspected, merged, updated, deleted) =>
      `已重整 ${inspected} 条记忆：合并 ${merged} 组，更新 ${updated} 条，清理 ${deleted} 条。`,
    reorganizedMemoriesClean: (inspected) =>
      `已检查 ${inspected} 条记忆，当前已足够整洁，无需调整。`,
    serversCount: (n) => `${n} 个服务`,
    noMcpServers: "暂未配置 MCP 服务。",
    mcpConnected: "已连接",
    mcpError: "异常",
    mcpReconnectAllTitle: "重连 / 刷新全部 MCP 服务",
    mcpReconnectServerTitle: "重连 / 刷新此 MCP 服务",
    mcpReconnecting: "重连中...",
    toolsCount: (n) => `${n} 个工具`,
  },
  messageList: {
    welcomeSubtitlePrefix: "轻量编码智能体 — 输入任务，或键入 ",
    welcomeSubtitleSuffix: " 查看斜杠命令。",
    starterPrompts: [
      {
        id: "explore",
        title: "探索工作区",
        subtitle: "梳理项目架构、入口文件与核心模块",
        prompt: "请检查当前工作区，总结项目架构、主要入口和核心模块。",
      },
      {
        id: "diagnostics",
        title: "运行诊断",
        subtitle: "检查 Git 状态与测试套件健康状况",
        prompt: "请检查当前的 git 状态并运行测试，确认项目处于健康状态。",
      },
      {
        id: "plan",
        title: "规划改动",
        subtitle: "在修改代码前先制定实现计划",
        prompt: "帮我回顾最近的改动，并规划下一步工程里程碑。",
      },
    ],
    assistantFallback: "助手",
    tokensInOut: (input, output) => `输入 ${input} · 输出 ${output}`,
    cacheHitBadge: (rate) => `缓存 ${rate}`,
    cacheHitTooltip: (cached, totalPrompt, write) =>
      write
        ? `本轮提示词缓存命中：${cached} / ${totalPrompt} 输入 Token（写入缓存：${write}）`
        : `本轮提示词缓存命中：${cached} / ${totalPrompt} 输入 Token`,
    tokenSpeedTooltip: (output, seconds, speed) =>
      `本轮输出速度：${output} 输出 Token / ${seconds}s（${speed}）`,
    streaming: "输出中",
    thinkingStreaming: "思考中...",
    thoughtProcess: "思考过程",
    msgTimestamp: (time) => time,
    agentWorking: "正在工作",
    agentThinking: "正在思考",
    toolTruncated: "已截断",
    toolRunning: "运行中",
    toolError: "失败",
    toolArguments: "参数",
    toolOutput: "输出",
    toolFullArtifact: (path) => `（完整输出文件：${path}）`,
    toolEmptyOutput: "（无输出）",
    toolProcessSummary: (calls, errorCount) => {
      const parts = calls.map((c) => `${c.count} ${c.name}`);
      const errs = errorCount > 0 ? `${errorCount} 项失败` : "";
      return [...parts, errs].filter(Boolean).join("  ");
    },
    stepSummary: "过程步骤",
    toolCallCountOne: (count) => `${count} 个工具调用`,
    toolCallCountMany: (count) => `${count} 个工具调用`,
    earlierStepsHidden: (n) => `已隐藏更早的 ${n} 条思考/工具过程（点击展开全部）`,
    transcriptAria: "对话消息列表",
    subAgentPrefix: "子智能体：",
    subAgentRunning: "运行中",
    subAgentDone: "已完成",
    inspect: "查看",
    approvalRequired: (toolName) => `需要权限审批：${toolName}`,
    allowOnce: "允许本次",
    allowSession: "本会话允许",
    allowAndWhitelistDir: "允许并将该外部路径加入临时白名单",
    deny: "拒绝",
    breakerTitle: "任务已自动熔断",
    breakerContinue: "继续执行",
    breakerTerminate: "终止",
    breakerDetails: "查看断点详情",
    breakerContinuePrompt: "请根据上方进度断点继续执行剩余任务。",
    breakerStats: (steps, toolCalls, toolErrors) =>
      `已执行 ${steps} 步 · ${toolCalls} 次工具调用${toolErrors > 0 ? ` · ${toolErrors} 次失败` : ""}`,
    breakerReason: (reason, limit) => {
      const secs = Math.max(1, Math.round(limit / 1000));
      switch (reason) {
        case "max-inner-steps":
          return {
            badge: "达到步数上限",
            description: `已达到单轮最大步数限制（${limit} 步）。`,
          };
        case "max-tool-calls":
          return {
            badge: "达到工具上限",
            description: `已达到单轮最大工具调用次数限制（${limit} 次）。`,
          };
        case "tool-error-circuit-breaker":
          return {
            badge: "连续工具失败",
            description: `连续 ${limit} 次工具执行失败，已触发自动熔断。`,
          };
        case "repeated-tool-results":
          return {
            badge: "重复只读调用",
            description: `同一只读工具连续 ${limit} 次返回相同结果，已暂停以防死循环。`,
          };
        case "turn-timeout":
          return {
            badge: "单轮超时",
            description: `单轮执行已超过 ${secs} 秒总超时限制。`,
          };
        case "llm-idle-timeout":
          return {
            badge: "模型响应超时",
            description: `模型流式输出超过 ${secs} 秒无新事件，已中断等待。`,
          };
        case "output-truncated":
          return {
            badge: "连续输出截断",
            description: `模型输出连续 ${limit} 次因长度限制被截断。`,
          };
        case "empty-model-response":
          return {
            badge: "模型空响应",
            description: `模型返回空响应${limit > 0 ? `（自动重试 ${limit} 次后仍为空）` : ""}。`,
          };
        default:
          return {
            badge: reason || "已暂停",
            description: `当前轮次已自动熔断（${reason || "circuit breaker"}）。`,
          };
      }
    },
    questionTitle: "智能体提问",
    questionFreeformPlaceholder: "输入自定义回答...",
    questionSubmit: "发送回答",
    questionSkip: "跳过",
    steerPendingBadge: "纠偏 · 待生效",
    steerAppliedBadge: "纠偏 · 已生效",
    bgCallbackCompleted: (taskId) => `后台任务 ${taskId} 已完成`,
    bgCallbackFailed: (taskId, code, signal) =>
      signal
        ? `后台任务 ${taskId} 已失败 (${signal})`
        : `后台任务 ${taskId} 已失败 (退出码 ${code ?? "?"})`,
    bgCallbackToggleTitle: "点击展开或收起回调详情",
    steerPendingHint: "等待当前步骤完成后生效",
    questionHintFreeform: "选择推荐选项，或直接输入回答",
    questionHintOptions: "选择一个选项以继续",
    commandOutput: "命令输出",
    commandRunning: "运行中",
    commandRunningHint: "正在执行命令，请稍候...",
    commandError: "执行失败",
    loadOlderHistoryTitle: "加载更早的历史消息",
    loadingOlderHistory: "正在加载更早历史...",
    interactiveUiAwaitingInput: "等待操作提交",
    interactiveUiSubmitted: "已提交",
    interactiveUiDismissed: "已关闭",
    interactiveUiCollapse: "折叠界面",
    interactiveUiExpand: "展开界面",
    interactiveUiViewSource: "查看 HTML 源码",
    interactiveUiPreview: "返回交互预览",
    interactiveUiOpenModal: "放大到窗口视图",
    interactiveUiDismiss: "关闭跳过",
    interactiveUiPendingHint: "在上方交互界面中完成操作以继续，或点击关闭跳过。",
  },
  composer: {
    slashPaletteAria: "斜杠命令提示",
    commandsCount: (n) => `命令 (${n})`,
    slashPaletteHint: "Tab 补全 · Esc 隐藏",
    mentionPaletteAria: "工作区文件与文件夹引用",
    mentionsCount: (n) => `文件与文件夹 (${n})`,
    mentionPaletteHint: "Tab / Enter 插入 · Esc 隐藏",
    mentionNoMatches: "未找到匹配的文件或文件夹",
    placeholderRunning: "输入内容以中途纠偏或追加后续任务...",
    placeholderIdle: "向 acode 提问，输入 @ 选择文件/文件夹，或 / 查看命令...",
    activeModelAria: "当前模型",
    remoteTag: " (远程)",
    refreshRemoteModelsTitle: "从提供商 API 刷新远程模型列表",
    thinkingLevelAria: "思考强度",
    thinkingPrefix: "思考:",
    thinkingLabels: {
      off: "关闭",
      low: "低",
      medium: "中",
      high: "高",
      xhigh: "极高",
    },
    permissionModeAria: "权限模式",
    permissionModePrefix: "权限:",
    permissionModeLabels: {
      default: "默认",
      "read-only": "只读",
      "auto-edit": "自动编辑",
      "full-auto": "完全自动",
    },
    permissionModeTitles: {
      default: "写入、命令执行、网络与 MCP 操作前询问确认",
      "read-only": "仅允许读取与只读命令；拒绝写入、变更执行、网络与 MCP",
      "auto-edit": "自动允许工作区内文件编辑；变更命令、网络与 MCP 仍询问",
      "full-auto": "自动批准所有工具调用，无需交互确认",
    },
    steer: "纠偏",
    followUp: "追加",
    stop: "停止",
    send: "发送",
    attachImageTitle: "添加图片（或直接粘贴截图）",
    attachFileTitle: "上传本地文件或图片（支持粘贴与拖拽）",
    mentionFileTitle: "引用工作区文件或文件夹 (@)",
    removeImageTitle: "移除图片",
    removeAttachmentTitle: "移除附件",
    imageAttachmentAlt: "附件图片",
    fileTooLargeNotice: (names, maxMb) => `已跳过超过 ${maxMb} MB 的文件：${names}`,
    contextUsageTooltip: (pct, used, limit) => `上下文使用率：${pct}（${used} / ${limit} tokens）`,
    contextUsageAria: (pct) => `上下文使用率 ${pct}`,
  },
  inspector: {
    ariaLabel: "会话检查面板",
    contextAndUsage: "上下文与用量",
    compacting: "压缩中...",
    compact: "压缩",
    provider: "提供商",
    messages: "消息数",
    role: "角色",
    inputTokens: "输入 Token",
    outputTokens: "输出 Token",
    cacheHitRate: "缓存命中率",
    cacheHitSummaryTooltip: (latestRate, sessionRate, cached, total) =>
      `本轮命中：${latestRate} · 会话累计：${sessionRate}（${cached} / ${total} 输入 Token）`,
    backToParent: "返回父会话",
    tasks: (done, total) => `任务 (${done}/${total})`,
    noTasks: "当前会话暂无任务清单。",
    backgroundTasks: (running, total) =>
      running > 0 ? `后台任务 (${running} 运行中 / ${total})` : `后台任务 (${total})`,
    noBackgroundTasks: "当前会话暂无后台任务。",
    bgStatusRunning: "运行中",
    bgStatusCompleted: "已完成",
    bgStatusFailed: (code, signal) => (signal ? `已失败 (${signal})` : `已失败 (${code ?? "?"})`),
    bgStopTitle: "停止后台任务",
    bgLogsToggleTitle: "展开/收起输出日志",
    bgLogsRefreshTitle: "刷新日志",
    bgNoOutput: "(暂无输出)",
    subAgents: (n) => `子智能体 (${n})`,
    noSubAgents: "当前会话尚未派生子智能体。",
    tools: (n) => `工具 (${n})`,
    toolCategoryLabel: (category) => {
      const map: Record<string, string> = {
        read: "读取",
        write: "写入",
        execute: "执行",
        network: "网络",
        memory: "记忆",
        mcp: "MCP",
        custom: "自定义",
      };
      return map[category] ?? category;
    },
    toolGroupLabel: (group) => {
      const map: Record<string, string> = {
        filesystem: "文件操作",
        shell: "终端执行",
        agent: "任务与协作",
        memory: "记忆",
        skills: "技能",
        quality: "验证与诊断",
        web: "网络",
        interaction: "用户交互",
        mcp: "MCP",
        plugin: "插件",
      };
      return map[group] ?? group;
    },
    worktreeHeading: "Git Worktree",
    worktreeBranch: "分支",
    worktreeBase: "基准",
    worktreeDirtyFiles: (n) => `${n} 变更`,
    worktreeAheadCommits: (n) => `领先 ${n} 提交`,
    worktreeClean: "工作区干净",
    worktreeMergeBtn: "合并到主分支",
    worktreeMergeAndCleanBtn: "合并并清理",
    worktreeRemoveBtn: "移除 Worktree",
    worktreeRemoveConfirmTitle: "移除 Worktree",
    worktreeRemoveConfirmBtn: "确认移除",
    worktreeConfirmRemove: (branch) =>
      `确定移除分支「${branch}」对应的 git worktree 吗？该 worktree 中未提交的修改将被丢弃。`,
    worktreeMergedNotice: (branch, target) => `已将「${branch}」合并到「${target}」。`,
    externalWhitelistHeading: (n) => `临时外部访问 (${n})`,
    externalWhitelistPlaceholder: "/path/to/external/dir 或 ~/file",
    externalWhitelistAddTitle: "允许内置文件工具读写；shell 仍为只读。重启后失效。",
    externalWhitelistRemoveTitle: "撤销临时访问权限",
    externalWhitelistEmpty: "暂无临时外部路径。此项仅存于内存，重启后失效。",
    externalWhitelistScopeHint:
      "内置文件工具可读写；shell（bash）仍为只读。重启后失效。需永久访问请编辑 permissions.allowedExternalRoots；需 shell 可写请用 sandbox.extraWritablePaths。",
    tabOverview: "概览",
    tabFiles: "文件",
    tabDiff: "文件 Diff",
    tabTerminal: "终端",
    filesRefreshTitle: "刷新文件列表",
    filesParentTitle: "返回上级目录",
    filesEmptyDir: "当前目录为空。",
    filesSelectHint: "选择左侧文件以预览代码。",
    filesBinaryHint: "暂不支持预览二进制文件。",
    filesTruncatedHint: "文件超过 512 KB，已截断显示。",
    diffRefreshTitle: "刷新 Git Diff",
    diffModeSplitTitle: "切换为左右对比 (Split Diff)",
    diffModeUnifiedTitle: "切换为合并视图 (Unified Diff)",
    diffNotGitRepo: "当前工作区不是 Git 仓库。",
    diffNoChanges: "当前工作区无未提交变更。",
    diffEmptySelection: "该文件暂无差异内容。",
    resizeHandleTitle: "拖拽调整宽度（双击重置）",
    terminalPlaceholder: "在当前工作区执行命令...",
    terminalRunTitle: "执行命令",
    terminalClearTitle: "清空终端输出",
    terminalRestartTitle: "重启终端 Shell",
    terminalEmptyHint: "在当前工作区运行命令并查看输出。",
    checkpoints: (n) => `检查点 (${n})`,
    noCheckpoints: "当前会话暂无文件变更检查点。",
    undoLatest: "撤销最近一轮",
    clearCheckpoints: "清空",
    clearCheckpointTitle: "清除此检查点（不改动文件）",
    rollbackToHere: "回滚到此变更前",
    checkpointFilesCount: (n) => `${n} 个文件`,
    jumpRailAria: "快速跳转到对话轮次",
    jumpToTurn: (index) => `跳转到第 ${index} 轮`,
    openSubAgentTitle: "查看关联的子智能体会话",
  },
};

export function getGuiMessages(locale: Locale): GuiMessages {
  return locale === "zh" ? ZH_MESSAGES : EN_MESSAGES;
}

const STORAGE_KEY = "acode-locale";

export function readStoredLocale(): Locale | null {
  try {
    const val = localStorage.getItem(STORAGE_KEY);
    if (val === "en" || val === "zh") return val;
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveStoredLocale(locale: Locale): void {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // ignore storage errors
  }
}
