import type { Locale, MemoryScope, PermissionMode, ThinkingLevel } from "./types";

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
    compacted: (count: number, consolidatedMemories?: number) => string;
    nothingNeeded: string;
  };
  sidebar: {
    ariaLabel: string;
    newSession: string;
    tabSessions: string;
    tabSkills: string;
    tabMemory: string;
    tabMcp: string;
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
    deleteSessionTitle: string;
    confirmDeleteSession: (title: string) => string;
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
    serversCount: (n: number) => string;
    noMcpServers: string;
    mcpConnected: string;
    mcpError: string;
    toolsCount: (n: number) => string;
  };
  messageList: {
    welcomeSubtitlePrefix: string;
    welcomeSubtitleSuffix: string;
    starterPrompts: StarterPromptItem[];
    assistantFallback: string;
    tokensInOut: (input: string, output: string) => string;
    streaming: string;
    thinkingStreaming: string;
    thoughtProcess: string;
    toolTruncated: string;
    toolRunning: string;
    toolError: string;
    toolArguments: string;
    toolOutput: string;
    toolFullArtifact: (path: string) => string;
    toolEmptyOutput: string;
    toolProcessSummary: (count: number, toolNames: string[], errorCount: number) => string;
    subAgentPrefix: string;
    subAgentRunning: string;
    subAgentDone: string;
    inspect: string;
    approvalRequired: (toolName: string) => string;
    allowOnce: string;
    allowSession: string;
    deny: string;
    commandOutput: string;
  };
  composer: {
    slashPaletteAria: string;
    commandsCount: (n: number) => string;
    slashPaletteHint: string;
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
    removeImageTitle: string;
    imageAttachmentAlt: string;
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
    backToParent: string;
    tasks: (done: number, total: number) => string;
    noTasks: string;
    subAgents: (n: number) => string;
    noSubAgents: string;
    tools: (n: number) => string;
    toolCategoryLabel: (category: string) => string;
  };
}

const EN_MESSAGES: GuiMessages = {
  documentTitle: "acode — A Simple General-Purpose Agent",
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
    tabSessions: "Sessions",
    tabSkills: "Skills",
    tabMemory: "Memory",
    tabMcp: "MCP",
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
    deleteSessionTitle: "Permanently delete session",
    confirmDeleteSession: (title) =>
      `Permanently delete session "${title}"? This removes its logs and cannot be undone.`,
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
    serversCount: (n) => `${n} servers`,
    noMcpServers: "No MCP servers configured.",
    mcpConnected: "Connected",
    mcpError: "Error",
    toolsCount: (n) => `${n} tools`,
  },
  messageList: {
    welcomeSubtitlePrefix: "A Simple General-Purpose Agent — type a task or press ",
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
    streaming: "streaming",
    thinkingStreaming: "Thinking...",
    thoughtProcess: "Thought process",
    toolTruncated: "truncated",
    toolRunning: "running",
    toolError: "error",
    toolArguments: "Arguments",
    toolOutput: "Output",
    toolFullArtifact: (path) => ` (full artifact: ${path})`,
    toolEmptyOutput: "(empty output)",
    toolProcessSummary: (count, toolNames, errorCount) => {
      const base = `${count} tool ${count === 1 ? "call" : "calls"}`;
      const names = toolNames.length > 0 ? ` · ${toolNames.join(", ")}` : "";
      const errs = errorCount > 0 ? ` · ${errorCount} failed` : "";
      return `${base}${names}${errs}`;
    },
    subAgentPrefix: "Sub-Agent:",
    subAgentRunning: "running",
    subAgentDone: "done",
    inspect: "Inspect",
    approvalRequired: (toolName) => `Approval Required: ${toolName}`,
    allowOnce: "Allow Once",
    allowSession: "Allow for Session",
    deny: "Deny",
    commandOutput: "command output",
  },
  composer: {
    slashPaletteAria: "Slash command suggestions",
    commandsCount: (n) => `Commands (${n})`,
    slashPaletteHint: "Tab to complete · Esc to hide",
    placeholderRunning: "Type to steer or queue a follow-up...",
    placeholderIdle: "Ask acode anything, or type / for commands...",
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
    removeImageTitle: "Remove image",
    imageAttachmentAlt: "Attached image",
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
    backToParent: "Back to Parent Session",
    tasks: (done, total) => `Tasks (${done}/${total})`,
    noTasks: "No active tasks yet.",
    subAgents: (n) => `Sub-Agents (${n})`,
    noSubAgents: "No child sub-agents in this session yet.",
    tools: (n) => `Tools (${n})`,
    toolCategoryLabel: (category) => category,
  },
};

const ZH_MESSAGES: GuiMessages = {
  documentTitle: "acode — 轻量通用智能体",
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
    tabSessions: "会话",
    tabSkills: "技能",
    tabMemory: "记忆",
    tabMcp: "MCP",
    sessionCount: (n) => `${n} 个会话`,
    forkTitle: "派生当前会话",
    fork: "派生",
    noSessions: "暂无会话。",
    untitledSession: "未命名会话",
    msgsCount: (n) => `${n} 条消息`,
    hideSessionTitle: "移入回收站（不会删除会话数据）",
    restoreHiddenSessions: (n) => `恢复已隐藏 (${n})`,
    trashLabel: (n) => `回收站 (${n})`,
    trashCount: (n) => `回收站共 ${n} 个会话`,
    trashEmpty: "回收站为空。",
    backToSessions: "返回",
    restoreSessionTitle: "恢复会话到侧栏",
    restoreSession: "恢复",
    restoreAllSessions: "全部恢复",
    deleteSessionTitle: "物理删除会话（不可恢复）",
    confirmDeleteSession: (title) =>
      `确定要物理删除会话「${title}」吗？该操作将清除日志与记录且无法恢复。`,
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
    serversCount: (n) => `${n} 个服务`,
    noMcpServers: "暂未配置 MCP 服务。",
    mcpConnected: "已连接",
    mcpError: "异常",
    toolsCount: (n) => `${n} 个工具`,
  },
  messageList: {
    welcomeSubtitlePrefix: "轻量通用智能体 — 输入任务，或键入 ",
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
    streaming: "输出中",
    thinkingStreaming: "思考中...",
    thoughtProcess: "思考过程",
    toolTruncated: "已截断",
    toolRunning: "运行中",
    toolError: "失败",
    toolArguments: "参数",
    toolOutput: "输出",
    toolFullArtifact: (path) => `（完整输出文件：${path}）`,
    toolEmptyOutput: "（无输出）",
    toolProcessSummary: (count, toolNames, errorCount) => {
      const names = toolNames.length > 0 ? ` · ${toolNames.join("、")}` : "";
      const errs = errorCount > 0 ? ` · ${errorCount} 项失败` : "";
      return `工具调用过程（${count} 次${names}${errs}）`;
    },
    subAgentPrefix: "子智能体：",
    subAgentRunning: "运行中",
    subAgentDone: "已完成",
    inspect: "查看",
    approvalRequired: (toolName) => `需要权限审批：${toolName}`,
    allowOnce: "允许本次",
    allowSession: "本会话允许",
    deny: "拒绝",
    commandOutput: "命令输出",
  },
  composer: {
    slashPaletteAria: "斜杠命令提示",
    commandsCount: (n) => `命令 (${n})`,
    slashPaletteHint: "Tab 补全 · Esc 隐藏",
    placeholderRunning: "输入内容以中途纠偏或追加后续任务...",
    placeholderIdle: "向 acode 提问，或输入 / 查看命令...",
    activeModelAria: "当前模型",
    remoteTag: " (远程)",
    refreshRemoteModelsTitle: "从提供商 API 刷新远程模型列表",
    thinkingLevelAria: "思考强度",
    thinkingPrefix: "思考：",
    thinkingLabels: {
      off: "关闭",
      low: "低",
      medium: "中",
      high: "高",
      xhigh: "极高",
    },
    permissionModeAria: "权限模式",
    permissionModePrefix: "权限：",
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
    removeImageTitle: "移除图片",
    imageAttachmentAlt: "附件图片",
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
    backToParent: "返回父会话",
    tasks: (done, total) => `任务 (${done}/${total})`,
    noTasks: "当前会话暂无任务清单。",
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
