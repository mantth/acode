import { useCallback, useEffect, useState } from "react";
import { guiApi } from "../api/client";
import type { GuiSettingsResponse, GuiSettingsScope, Locale } from "../types";
import { resolveDefaultModelForProvider } from "../utils/provider-default-model";
import { FlatSelect } from "./FlatSelect";
import { CheckIcon, CloseIcon, EyeIcon, PlusIcon, SaveIcon, TrashIcon } from "./Icons";

type SettingsTab =
  | "general"
  | "providers"
  | "security"
  | "context"
  | "subagents"
  | "plugins"
  | "json";

interface SettingsModalProps {
  open: boolean;
  locale: Locale;
  onClose: () => void;
  onSaved: (nextLocale?: Locale) => Promise<void> | void;
}

const PERMISSION_POLICIES = ["allow", "ask", "deny"] as const;
const PERMISSION_MODES = ["default", "read-only", "auto-edit", "full-auto"] as const;
const THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh"] as const;
const PROVIDER_PROTOCOLS = ["openai-compat", "openai-responses", "anthropic", "gemini"] as const;
const SANDBOX_MODES = ["off", "auto", "bwrap", "seatbelt", "mxc", "docker"] as const;
const MXC_CONTAINMENTS = ["process", "isolation_session"] as const;
const PTC_TOOL_CATEGORIES = [
  "read",
  "write",
  "execute",
  "network",
  "memory",
  "mcp",
  "custom",
] as const;
const PTC_OUTPUT_FORMATS = ["json", "text"] as const;

interface BundledPluginMeta {
  id: string;
  labelEn: string;
  labelZh: string;
  descEn: string;
  descZh: string;
  hasSettings?: boolean;
}

const BUNDLED_OPTIONAL_PLUGINS: BundledPluginMeta[] = [
  {
    id: "ptc",
    labelEn: "Programmatic Tool Calling (PTC)",
    labelZh: "程序化工具调用 (PTC)",
    descEn:
      "Injects `ptc_execute` to compose allowlisted tools inside an isolated QuickJS sandbox.",
    descZh: "注入 `ptc_execute`，在隔离的 QuickJS 沙箱中用 JS 编排组合允许调用的工具。",
    hasSettings: true,
  },
  {
    id: "ripgrep",
    labelEn: "Ripgrep Search (rg)",
    labelZh: "Ripgrep 快速搜索 (rg)",
    descEn: "Auto-detects local `rg` binary and injects the fast `rg` search tool when available.",
    descZh: "自动探测本地 `rg` 命令，可用时注入高性能 `rg` 搜索工具。",
  },
  {
    id: "trace-inspector",
    labelEn: "Trace Replay Inspector",
    labelZh: "Trace 回放分析面板",
    descEn: "Adds a right-sidebar panel for step-by-step trace replay and context growth charts.",
    descZh: "在右侧栏注入 Trace 回放、耗时统计与上下文增长曲线面板。",
  },
  {
    id: "ask-question",
    labelEn: "Ask Question",
    labelZh: "结构化提问 (ask_question)",
    descEn: "Allows the agent to ask structured multiple-choice / write-in questions in the UI.",
    descZh: "允许智能体在界面中弹出结构化选项/输入卡片向用户提问。",
  },
  {
    id: "interactive-ui",
    labelEn: "Interactive UI (render_ui)",
    labelZh: "交互式界面 (render_ui)",
    descEn:
      "Lets the agent render sandboxed interactive HTML/SVG/JS widgets inline in chat with optional form submission.",
    descZh: "允许智能体在对话流中直接渲染沙箱隔离的交互式 HTML/SVG/JS 界面组件，并支持表单数据回传。",
  },
  {
    id: "web-search",
    labelEn: "Web Search",
    labelZh: "网页搜索 (web_search)",
    descEn: "Enables live web search via configured search providers.",
    descZh: "启用联网搜索工具 `web_search`。",
  },
  {
    id: "web-fetch",
    labelEn: "Web Fetch",
    labelZh: "网页抓取 (web_fetch)",
    descEn: "Fetches web pages and converts them into clean readable Markdown.",
    descZh: "抓取网页内容并转换为易读的 Markdown 文本。",
  },
  {
    id: "deepseek-search",
    labelEn: "DeepSeek Search",
    labelZh: "DeepSeek 联网搜索",
    descEn: "Registers DeepSeek-backed web search provider support.",
    descZh: "注册 DeepSeek 搜索提供商支持。",
  },
  {
    id: "arbor-inbox",
    labelEn: "Arbor MCP Inbox",
    labelZh: "Arbor MCP 收件箱",
    descEn: "Proactively syncs Arbor MCP inbox messages, approvals, and sidebar panel.",
    descZh: "主动同步 Arbor MCP 收件箱消息、审批与侧边栏面板。",
  },
];

const BUNDLED_PLUGIN_IDS = new Set(BUNDLED_OPTIONAL_PLUGINS.map((p) => p.id));
const MXC_DRIVE_LETTERS = [
  "Z",
  "Y",
  "X",
  "W",
  "V",
  "U",
  "T",
  "S",
  "R",
  "Q",
  "P",
  "O",
  "N",
  "M",
  "L",
  "K",
  "J",
  "I",
  "H",
  "G",
  "F",
  "E",
  "D",
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function getNested(
  draft: Record<string, unknown>,
  effective: Record<string, unknown>,
  section: string,
): Record<string, unknown> {
  return {
    ...asRecord(effective[section]),
    ...asRecord(draft[section]),
  };
}

interface EditableModelEntry {
  id: string;
  label?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

function parseProviderModels(raw: unknown): EditableModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: EditableModelEntry[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      result.push({ id: item.trim() });
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!id) continue;
      result.push({
        id,
        ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
        ...(typeof rec.contextWindow === "number" &&
        Number.isFinite(rec.contextWindow) &&
        rec.contextWindow > 0
          ? { contextWindow: Math.round(rec.contextWindow) }
          : {}),
        ...(typeof rec.maxOutputTokens === "number" &&
        Number.isFinite(rec.maxOutputTokens) &&
        rec.maxOutputTokens > 0
          ? { maxOutputTokens: Math.round(rec.maxOutputTokens) }
          : {}),
      });
    }
  }
  return result;
}

function serializeProviderModels(
  entries: EditableModelEntry[],
): Array<string | EditableModelEntry> {
  return entries
    .filter((entry) => entry.id.trim().length > 0)
    .map((entry) => {
      const id = entry.id.trim();
      const hasOverrides =
        Boolean(entry.label?.trim()) ||
        (typeof entry.contextWindow === "number" && entry.contextWindow > 0) ||
        (typeof entry.maxOutputTokens === "number" && entry.maxOutputTokens > 0);
      if (!hasOverrides) return id;
      return {
        id,
        ...(entry.label?.trim() ? { label: entry.label.trim() } : {}),
        ...(typeof entry.contextWindow === "number" && entry.contextWindow > 0
          ? { contextWindow: Math.round(entry.contextWindow) }
          : {}),
        ...(typeof entry.maxOutputTokens === "number" && entry.maxOutputTokens > 0
          ? { maxOutputTokens: Math.round(entry.maxOutputTokens) }
          : {}),
      };
    });
}

export function SettingsModal({ open, locale, onClose, onSaved }: SettingsModalProps) {
  const isZh = locale === "zh";
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [data, setData] = useState<GuiSettingsResponse | null>(null);

  const [scope, setScope] = useState<GuiSettingsScope>("global");
  const [tab, setTab] = useState<SettingsTab>("general");
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [jsonText, setJsonText] = useState("{}");
  const [externalRootsText, setExternalRootsText] = useState("");
  const [selectedProvider, setSelectedProvider] = useState("openai");
  const [newProviderName, setNewProviderName] = useState("");
  const [newModelId, setNewModelId] = useState("");
  const [newPluginSpecifier, setNewPluginSpecifier] = useState("");
  const [ptcAllowedToolsText, setPtcAllowedToolsText] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);

  const syncDraftFromData = useCallback(
    (resp: GuiSettingsResponse, targetScope: GuiSettingsScope) => {
      const raw = targetScope === "project" ? resp.projectConfig : resp.globalConfig;
      const cloned = cloneJson(raw ?? {});
      setDraft(cloned);
      setJsonText(JSON.stringify(cloned, null, 2));
      const mergedPermissions = getNested(cloned, resp.effectiveConfig, "permissions");
      setExternalRootsText(
        Array.isArray(mergedPermissions.allowedExternalRoots)
          ? (mergedPermissions.allowedExternalRoots as string[]).join("\n")
          : "",
      );
      const mergedPtc = getNested(cloned, resp.effectiveConfig, "ptc");
      setPtcAllowedToolsText(
        Array.isArray(mergedPtc.allowedTools)
          ? (mergedPtc.allowedTools as string[]).join(", ")
          : "",
      );
      const effectiveDefault = asString(
        cloned.defaultProvider ?? resp.effectiveConfig.defaultProvider,
        "openai",
      );
      setSelectedProvider(effectiveDefault || "openai");
    },
    [],
  );

  const loadSettings = useCallback(
    async (keepScope?: GuiSettingsScope) => {
      setLoading(true);
      setError(null);
      setNotice(null);
      try {
        const resp = await guiApi.getSettings();
        setData(resp);
        const nextScope = keepScope ?? (resp.projectExists ? "project" : "global");
        setScope(nextScope);
        syncDraftFromData(resp, nextScope);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [syncDraftFromData],
  );

  useEffect(() => {
    if (!open) return;
    void loadSettings();
  }, [open, loadSettings]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const effective = data?.effectiveConfig ?? {};

  const updateDraft = (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => {
    setDraft((prev) => {
      const next = updater(cloneJson(prev));
      setJsonText(JSON.stringify(next, null, 2));
      return next;
    });
    setNotice(null);
    setError(null);
  };

  const setTopField = (key: string, value: unknown) => {
    updateDraft((next) => {
      if (value === undefined || value === "") {
        delete next[key];
      } else {
        next[key] = value;
      }
      return next;
    });
  };

  const handleDefaultProviderChange = (providerName: string) => {
    updateDraft((next) => {
      next.defaultProvider = providerName;
      const nextDefaultModel = resolveDefaultModelForProvider(providerName, effective, next);
      if (nextDefaultModel) {
        next.defaultModel = nextDefaultModel;
      }
      return next;
    });
  };

  const setSectionField = (section: string, key: string, value: unknown) => {
    updateDraft((next) => {
      const sec = asRecord(next[section]);
      if (value === undefined || value === "") {
        delete sec[key];
      } else {
        sec[key] = value;
      }
      if (Object.keys(sec).length === 0) {
        delete next[section];
      } else {
        next[section] = sec;
      }
      return next;
    });
  };

  const setProviderField = (providerName: string, key: string, value: unknown) => {
    updateDraft((next) => {
      const providers = asRecord(next.providers);
      const current = asRecord(providers[providerName]);
      if (value === undefined || value === "") {
        delete current[key];
      } else {
        current[key] = value;
      }
      providers[providerName] = current;
      next.providers = providers;
      return next;
    });
  };

  const updateProviderModels = (
    providerName: string,
    currentModels: EditableModelEntry[],
    updater: (list: EditableModelEntry[]) => EditableModelEntry[],
  ) => {
    const nextList = updater(currentModels);
    const serialized = serializeProviderModels(nextList);
    setProviderField(providerName, "models", serialized.length > 0 ? serialized : undefined);
  };

  const handleSwitchScope = (nextScope: GuiSettingsScope) => {
    if (!data || nextScope === scope) return;
    setScope(nextScope);
    setError(null);
    setNotice(null);
    syncDraftFromData(data, nextScope);
  };

  const handleAddProvider = () => {
    const trimmed = newProviderName.trim();
    if (!trimmed) return;
    updateDraft((next) => {
      const providers = asRecord(next.providers);
      if (!providers[trimmed]) {
        providers[trimmed] = {
          protocol: "openai-compat",
          baseUrl: "",
          apiKeyEnv: `${trimmed.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`,
        };
      }
      next.providers = providers;
      return next;
    });
    setSelectedProvider(trimmed);
    setNewProviderName("");
  };

  const handleRemoveProvider = (providerName: string) => {
    updateDraft((next) => {
      const providers = asRecord(next.providers);
      delete providers[providerName];
      if (Object.keys(providers).length === 0) {
        delete next.providers;
      } else {
        next.providers = providers;
      }
      return next;
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      let payload = draft;
      if (tab === "json") {
        const parsed: unknown = JSON.parse(jsonText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(isZh ? "JSON 根节点必须是一个对象" : "Root JSON must be an object");
        }
        payload = parsed as Record<string, unknown>;
        setDraft(payload);
      }

      const res = await guiApi.saveSettings(scope, payload);
      setNotice(isZh ? `已保存到 ${res.filePath}` : `Saved to ${res.filePath}`);
      const refreshed = await guiApi.getSettings();
      setData(refreshed);
      syncDraftFromData(refreshed, scope);
      const nextLocale =
        payload.locale === "zh" || payload.locale === "en" ? (payload.locale as Locale) : undefined;
      await onSaved(nextLocale);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const allProviderNames = Array.from(
    new Set([
      ...(data?.builtinProviders ?? []),
      ...Object.keys(asRecord(effective.providers)),
      ...Object.keys(asRecord(draft.providers)),
    ]),
  );

  const activeProviderEff = asRecord(asRecord(effective.providers)[selectedProvider]);
  const activeProviderDraft = asRecord(asRecord(draft.providers)[selectedProvider]);
  const activeProviderMerged = { ...activeProviderEff, ...activeProviderDraft };
  const isCustomProvider = !(data?.builtinProviders ?? []).includes(selectedProvider);

  const permissionsMerged = getNested(draft, effective, "permissions");
  const sandboxMerged = getNested(draft, effective, "sandbox");
  const contextMerged = getNested(draft, effective, "context");
  const memoryMerged = getNested(draft, effective, "memory");
  const subAgentsMerged = getNested(draft, effective, "subAgents");
  const ptcMerged = getNested(draft, effective, "ptc");

  const configuredPlugins: string[] = Array.isArray(draft.plugins)
    ? draft.plugins.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : Array.isArray(effective.plugins)
      ? effective.plugins.filter(
          (item): item is string => typeof item === "string" && item.trim() !== "",
        )
      : [];
  const configuredPluginsSet = new Set(configuredPlugins);
  const customPlugins = configuredPlugins.filter((p) => !BUNDLED_PLUGIN_IDS.has(p));
  const loadedPluginsSet = new Set(data?.pluginStatus?.loadedPlugins ?? []);

  const ptcAllowedCategories: string[] = Array.isArray(ptcMerged.allowedCategories)
    ? ptcMerged.allowedCategories.filter((c): c is string => typeof c === "string")
    : ["read"];
  const ptcAllowedCategoriesSet = new Set(ptcAllowedCategories);

  const togglePlugin = (specifier: string, enabled: boolean) => {
    updateDraft((next) => {
      const current = Array.isArray(next.plugins)
        ? next.plugins.filter((p): p is string => typeof p === "string" && p.trim() !== "")
        : [...configuredPlugins];
      const filtered = current.filter((p) => p !== specifier);
      next.plugins = enabled ? [...filtered, specifier] : filtered;
      return next;
    });
  };

  const handleAddCustomPlugin = () => {
    const trimmed = newPluginSpecifier.trim();
    if (!trimmed) return;
    togglePlugin(trimmed, true);
    setNewPluginSpecifier("");
  };

  const togglePtcCategory = (cat: string, enabled: boolean) => {
    const nextCats = enabled
      ? [...new Set([...ptcAllowedCategories, cat])]
      : ptcAllowedCategories.filter((c) => c !== cat);
    setSectionField("ptc", "allowedCategories", nextCats);
  };

  const activeFilePath =
    scope === "project" ? (data?.projectConfigPath ?? "") : (data?.globalConfigPath ?? "");
  const activeFileExists =
    scope === "project" ? Boolean(data?.projectExists) : Boolean(data?.globalExists);

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: "general", label: isZh ? "常规" : "General" },
    { id: "providers", label: isZh ? "模型提供商" : "Providers" },
    { id: "security", label: isZh ? "权限与沙箱" : "Security" },
    { id: "context", label: isZh ? "上下文与记忆" : "Context & Memory" },
    { id: "subagents", label: isZh ? "子智能体" : "Sub-Agents" },
    { id: "plugins", label: isZh ? "插件" : "Plugins" },
    { id: "json", label: "JSON" },
  ];

  const permissionFields: Array<{ key: string; label: string }> = [
    { key: "read", label: isZh ? "工作区读取 (read)" : "Workspace Read (read)" },
    { key: "memory", label: isZh ? "记忆读写 (memory)" : "Memory (memory)" },
    { key: "write", label: isZh ? "文件写入/编辑 (write)" : "File Write (write)" },
    { key: "execute", label: isZh ? "命令执行 (execute)" : "Shell Execute (execute)" },
    {
      key: "executeReadOnly",
      label: isZh ? "只读命令 (executeReadOnly)" : "Read-Only Shell (executeReadOnly)",
    },
    { key: "network", label: isZh ? "网络访问 (network)" : "Network (network)" },
    { key: "mcp", label: isZh ? "MCP 工具 (mcp)" : "MCP Tools (mcp)" },
    {
      key: "outsideWorkspaceRead",
      label: isZh ? "工作区外读取" : "Outside Workspace Read",
    },
    {
      key: "outsideWorkspaceWrite",
      label: isZh ? "工作区外写入" : "Outside Workspace Write",
    },
  ];

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? "设置" : "Settings"}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={isZh ? "关闭" : "Close"}
        onClick={onClose}
      />
      <div className="modal-card settings-modal-card">
        <div className="modal-header">
          <div className="settings-header-title">
            <h3 className="modal-title">{isZh ? "设置" : "Settings"}</h3>
            <div className="settings-scope-switch" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={scope === "global"}
                className={`settings-scope-btn${scope === "global" ? " active" : ""}`}
                onClick={() => handleSwitchScope("global")}
              >
                {isZh ? "全局配置" : "Global"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === "project"}
                className={`settings-scope-btn${scope === "project" ? " active" : ""}`}
                onClick={() => handleSwitchScope("project")}
              >
                {isZh ? "当前项目" : "Project"}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn compact-icon-btn"
            title={isZh ? "关闭" : "Close"}
            aria-label={isZh ? "关闭" : "Close"}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="settings-path-bar">
          <span className="mono settings-path-text" title={activeFilePath}>
            {activeFilePath || "..."}
          </span>
          <span className={`pill ${activeFileExists ? "success" : ""}`}>
            {activeFileExists
              ? isZh
                ? "已存在"
                : "Exists"
              : isZh
                ? "保存时自动创建"
                : "Will create on save"}
          </span>
        </div>

        <div className="settings-layout">
          <nav className="settings-nav" aria-label={isZh ? "设置分类" : "Settings sections"}>
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`settings-nav-btn${tab === item.id ? " active" : ""}`}
                onClick={() => {
                  if (tab === "json" && item.id !== "json") {
                    try {
                      const parsed: unknown = JSON.parse(jsonText);
                      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                        const nextDraft = parsed as Record<string, unknown>;
                        setDraft(nextDraft);
                        const mergedPerms = getNested(nextDraft, effective, "permissions");
                        setExternalRootsText(
                          Array.isArray(mergedPerms.allowedExternalRoots)
                            ? (mergedPerms.allowedExternalRoots as string[]).join("\n")
                            : "",
                        );
                        setError(null);
                      }
                    } catch {
                      // keep existing draft if JSON is mid-edit
                    }
                  }
                  setTab(item.id);
                }}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="settings-content">
            {loading ? (
              <div className="empty-hint">{isZh ? "正在加载配置..." : "Loading settings..."}</div>
            ) : (
              <>
                {tab === "general" && (
                  <div className="settings-grid">
                    <label className="settings-field">
                      <span>{isZh ? "默认提供商 (defaultProvider)" : "Default Provider"}</span>
                      <FlatSelect
                        size="lg"
                        value={asString(
                          draft.defaultProvider ?? effective.defaultProvider,
                          "openai",
                        )}
                        options={allProviderNames.map((name) => ({ value: name, label: name }))}
                        onChange={handleDefaultProviderChange}
                      />
                    </label>

                    <label className="settings-field">
                      <span>{isZh ? "默认模型 (defaultModel)" : "Default Model"}</span>
                      <input
                        type="text"
                        value={asString(draft.defaultModel ?? effective.defaultModel, "")}
                        placeholder="gpt-4o / deepseek-chat"
                        onChange={(e) => setTopField("defaultModel", e.target.value)}
                      />
                    </label>

                    <label className="settings-field">
                      <span>{isZh ? "界面语言 (locale)" : "Language (locale)"}</span>
                      <FlatSelect
                        size="lg"
                        value={asString(draft.locale ?? effective.locale, "en")}
                        options={[
                          { value: "en", label: "English (en)" },
                          { value: "zh", label: "简体中文 (zh)" },
                        ]}
                        onChange={(val) => setTopField("locale", val)}
                      />
                    </label>

                    <label className="settings-field">
                      <span>{isZh ? "权限模式 (permissionMode)" : "Permission Mode"}</span>
                      <FlatSelect
                        size="lg"
                        value={asString(
                          draft.permissionMode ?? effective.permissionMode,
                          "default",
                        )}
                        options={PERMISSION_MODES.map((m) => ({ value: m, label: m }))}
                        onChange={(val) => setTopField("permissionMode", val)}
                      />
                    </label>

                    <label className="settings-field">
                      <span>{isZh ? "默认思考强度 (thinkingLevel)" : "Thinking Level"}</span>
                      <FlatSelect
                        size="lg"
                        value={asString(draft.thinkingLevel ?? effective.thinkingLevel, "off")}
                        options={THINKING_LEVELS.map((lvl) => ({ value: lvl, label: lvl }))}
                        onChange={(val) => setTopField("thinkingLevel", val)}
                      />
                    </label>

                    <label className="settings-field">
                      <span>{isZh ? "默认前端 (frontend)" : "Default Frontend"}</span>
                      <FlatSelect
                        size="lg"
                        value={asString(draft.frontend ?? effective.frontend, "tui")}
                        options={[
                          { value: "tui", label: "tui" },
                          { value: "gui", label: "gui" },
                        ]}
                        onChange={(val) => setTopField("frontend", val)}
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "单轮最大步数 (maxInnerSteps, 0=不限)"
                          : "Max Inner Steps (0=unlimited)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={asNumber(draft.maxInnerSteps ?? effective.maxInnerSteps, 0)}
                        onChange={(e) =>
                          setTopField("maxInnerSteps", Math.max(0, Number(e.target.value) || 0))
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "单轮最大工具调用数 (maxToolCallsPerTurn, 0=不限)"
                          : "Max Tool Calls / Turn (0=unlimited)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={asNumber(
                          draft.maxToolCallsPerTurn ?? effective.maxToolCallsPerTurn,
                          0,
                        )}
                        onChange={(e) =>
                          setTopField(
                            "maxToolCallsPerTurn",
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "连续工具失败熔断 (maxConsecutiveToolErrors, 0=关闭)"
                          : "Consecutive Tool Errors Limit (0=disabled)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={asNumber(
                          draft.maxConsecutiveToolErrors ?? effective.maxConsecutiveToolErrors,
                          5,
                        )}
                        onChange={(e) =>
                          setTopField(
                            "maxConsecutiveToolErrors",
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "重复只读结果熔断 (maxRepeatedToolResults, 0=关闭)"
                          : "Repeated Read-Only Tool Limit (0=disabled)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={asNumber(
                          draft.maxRepeatedToolResults ?? effective.maxRepeatedToolResults,
                          2,
                        )}
                        onChange={(e) =>
                          setTopField(
                            "maxRepeatedToolResults",
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "连续输出截断熔断 (maxConsecutiveLengthResponses, 0=关闭)"
                          : "Consecutive Length-Truncated Limit (0=disabled)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={asNumber(
                          draft.maxConsecutiveLengthResponses ??
                            effective.maxConsecutiveLengthResponses,
                          2,
                        )}
                        onChange={(e) =>
                          setTopField(
                            "maxConsecutiveLengthResponses",
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "空响应恢复重试次数 (maxEmptyResponseRetries, 0=不重试)"
                          : "Empty Response Recovery Retries (0=no retry)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={asNumber(
                          draft.maxEmptyResponseRetries ?? effective.maxEmptyResponseRetries,
                          1,
                        )}
                        onChange={(e) =>
                          setTopField(
                            "maxEmptyResponseRetries",
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "单轮总超时 ms (turnTimeoutMs, 0=不限)"
                          : "Turn Timeout ms (turnTimeoutMs, 0=disabled)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        step={1000}
                        value={asNumber(draft.turnTimeoutMs ?? effective.turnTimeoutMs, 1_200_000)}
                        onChange={(e) =>
                          setTopField("turnTimeoutMs", Math.max(0, Number(e.target.value) || 0))
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "LLM 流空闲超时 ms (llmIdleTimeoutMs, 0=不限)"
                          : "LLM Stream Idle Timeout ms (0=disabled)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        step={1000}
                        value={asNumber(
                          draft.llmIdleTimeoutMs ?? effective.llmIdleTimeoutMs,
                          60_000,
                        )}
                        onChange={(e) =>
                          setTopField("llmIdleTimeoutMs", Math.max(0, Number(e.target.value) || 0))
                        }
                      />
                    </label>

                    <label className="settings-field">
                      <span>
                        {isZh
                          ? "单次工具超时 ms (toolExecutionTimeoutMs, 0=不限)"
                          : "Tool Execution Timeout ms (0=disabled)"}
                      </span>
                      <input
                        type="number"
                        min={0}
                        step={1000}
                        value={asNumber(
                          draft.toolExecutionTimeoutMs ?? effective.toolExecutionTimeoutMs,
                          300_000,
                        )}
                        onChange={(e) =>
                          setTopField(
                            "toolExecutionTimeoutMs",
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </label>
                  </div>
                )}

                {tab === "providers" && (
                  <div className="settings-providers">
                    <div className="settings-provider-bar">
                      <FlatSelect
                        size="lg"
                        value={selectedProvider}
                        options={allProviderNames.map((name) => ({ value: name, label: name }))}
                        onChange={(val) => {
                          setSelectedProvider(val);
                          setShowApiKey(false);
                        }}
                      />
                      <input
                        type="text"
                        value={newProviderName}
                        placeholder={isZh ? "新增自定义提供商名..." : "New provider name..."}
                        onChange={(e) => setNewProviderName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleAddProvider();
                        }}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        title={isZh ? "添加提供商" : "Add provider"}
                        aria-label={isZh ? "添加提供商" : "Add provider"}
                        disabled={!newProviderName.trim()}
                        onClick={handleAddProvider}
                      >
                        <PlusIcon size={14} />
                      </button>
                      {isCustomProvider && (
                        <button
                          type="button"
                          className="icon-btn danger"
                          title={isZh ? "删除自定义提供商" : "Remove custom provider"}
                          aria-label={isZh ? "删除自定义提供商" : "Remove custom provider"}
                          onClick={() => {
                            handleRemoveProvider(selectedProvider);
                            setSelectedProvider("openai");
                          }}
                        >
                          <TrashIcon size={14} />
                        </button>
                      )}
                    </div>

                    <div className="settings-grid">
                      <label className="settings-field">
                        <span>{isZh ? "协议类型 (protocol)" : "Protocol"}</span>
                        <FlatSelect
                          size="lg"
                          value={asString(activeProviderMerged.protocol, "openai-compat")}
                          options={PROVIDER_PROTOCOLS.map((p) => ({ value: p, label: p }))}
                          onChange={(val) => setProviderField(selectedProvider, "protocol", val)}
                        />
                      </label>

                      <label className="settings-field">
                        <span>{isZh ? "API Base URL" : "API Base URL"}</span>
                        <input
                          type="text"
                          value={asString(activeProviderMerged.baseUrl, "")}
                          placeholder="https://api.openai.com/v1"
                          onChange={(e) =>
                            setProviderField(selectedProvider, "baseUrl", e.target.value)
                          }
                        />
                      </label>

                      <label className="settings-field">
                        <span>{isZh ? "API Key 环境变量名 (apiKeyEnv)" : "API Key Env Var"}</span>
                        <input
                          type="text"
                          value={asString(activeProviderMerged.apiKeyEnv, "")}
                          placeholder="OPENAI_API_KEY"
                          onChange={(e) =>
                            setProviderField(selectedProvider, "apiKeyEnv", e.target.value)
                          }
                        />
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh ? "API Key（可选，留空则读环境变量）" : "API Key (optional)"}
                        </span>
                        <div className="settings-password-wrap">
                          <input
                            type={showApiKey ? "text" : "password"}
                            value={asString(
                              activeProviderDraft.apiKey ?? activeProviderEff.apiKey,
                              "",
                            )}
                            placeholder={isZh ? "推荐使用环境变量，不落盘" : "Prefer env var"}
                            onChange={(e) =>
                              setProviderField(selectedProvider, "apiKey", e.target.value)
                            }
                          />
                          <button
                            type="button"
                            className="icon-btn compact-icon-btn"
                            title={showApiKey ? (isZh ? "隐藏" : "Hide") : isZh ? "显示" : "Show"}
                            aria-label={showApiKey ? "Hide API key" : "Show API key"}
                            onClick={() => setShowApiKey((v) => !v)}
                          >
                            <EyeIcon size={13} />
                          </button>
                        </div>
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh ? "提供商默认模型 (defaultModel)" : "Provider Default Model"}
                        </span>
                        <input
                          type="text"
                          value={asString(activeProviderMerged.defaultModel, "")}
                          placeholder="gpt-4o"
                          onChange={(e) =>
                            setProviderField(selectedProvider, "defaultModel", e.target.value)
                          }
                        />
                      </label>

                      <label className="settings-field">
                        <span>{isZh ? "上下文窗口 (contextWindow)" : "Context Window"}</span>
                        <input
                          type="number"
                          min={1024}
                          value={asNumber(activeProviderMerged.contextWindow, 512000)}
                          onChange={(e) =>
                            setProviderField(
                              selectedProvider,
                              "contextWindow",
                              Number(e.target.value) || undefined,
                            )
                          }
                        />
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh ? "最大输出 Token (maxOutputTokens)" : "Max Output Tokens"}
                        </span>
                        <input
                          type="number"
                          min={256}
                          value={asNumber(activeProviderMerged.maxOutputTokens, 16384)}
                          onChange={(e) =>
                            setProviderField(
                              selectedProvider,
                              "maxOutputTokens",
                              Number(e.target.value) || undefined,
                            )
                          }
                        />
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(activeProviderMerged.preferRemoteModels, false)}
                          onChange={(e) =>
                            setProviderField(
                              selectedProvider,
                              "preferRemoteModels",
                              e.target.checked,
                            )
                          }
                        />
                        <span>
                          {isZh
                            ? "优先从远端 /models 接口拉取模型列表"
                            : "Prefer fetching remote /models list"}
                        </span>
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(activeProviderMerged.sendSessionIdHeader, false)}
                          onChange={(e) =>
                            setProviderField(
                              selectedProvider,
                              "sendSessionIdHeader",
                              e.target.checked,
                            )
                          }
                        />
                        <span>
                          {isZh
                            ? "携带会话 ID 请求头 (sendSessionIdHeader)"
                            : "Send session ID header (sendSessionIdHeader)"}
                        </span>
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "会话 ID 请求头名称 (sessionIdHeaderName)"
                            : "Session ID Header Name (sessionIdHeaderName)"}
                        </span>
                        <input
                          type="text"
                          className="mono"
                          disabled={!asBoolean(activeProviderMerged.sendSessionIdHeader, false)}
                          value={asString(activeProviderMerged.sessionIdHeaderName, "")}
                          placeholder="x-session-id (e.g. x-opencode-session)"
                          onChange={(e) =>
                            setProviderField(
                              selectedProvider,
                              "sessionIdHeaderName",
                              e.target.value,
                            )
                          }
                        />
                      </label>
                    </div>

                    {(() => {
                      const providerModels = parseProviderModels(activeProviderMerged.models);
                      const providerDefaultCtx = asNumber(
                        activeProviderMerged.contextWindow,
                        512000,
                      );
                      const providerDefaultOut = asNumber(
                        activeProviderMerged.maxOutputTokens,
                        16384,
                      );
                      const handleAddModel = () => {
                        const trimmed = newModelId.trim();
                        if (!trimmed) return;
                        if (providerModels.some((m) => m.id === trimmed)) {
                          setNewModelId("");
                          return;
                        }
                        updateProviderModels(selectedProvider, providerModels, (list) => [
                          ...list,
                          { id: trimmed },
                        ]);
                        setNewModelId("");
                      };

                      return (
                        <div className="settings-models-section">
                          <h4 className="settings-section-title">
                            {isZh
                              ? "模型独立上下文与输出大小 (models)"
                              : "Per-Model Context & Output Limits (models)"}
                          </h4>
                          <p className="settings-hint">
                            {isZh
                              ? "可为特定模型单独设置上下文窗口和最大输出 Token；留空则继承上方提供商默认值。"
                              : "Override context window and max output tokens for individual models; leave blank to inherit provider defaults."}
                          </p>

                          <div className="settings-model-add">
                            <input
                              type="text"
                              className="mono"
                              value={newModelId}
                              placeholder={
                                isZh
                                  ? "输入模型 ID（如 gpt-5、claude-sonnet-4）"
                                  : "Model ID (e.g. gpt-5, claude-sonnet-4)"
                              }
                              onChange={(e) => setNewModelId(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  handleAddModel();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn-secondary"
                              disabled={!newModelId.trim()}
                              onClick={handleAddModel}
                            >
                              <PlusIcon size={13} />
                              <span>{isZh ? "添加模型" : "Add Model"}</span>
                            </button>
                          </div>

                          {providerModels.length > 0 && (
                            <div className="settings-models-list">
                              <div className="settings-model-row settings-model-head">
                                <span>{isZh ? "模型 ID" : "Model ID"}</span>
                                <span>{isZh ? "上下文窗口" : "Context Window"}</span>
                                <span>{isZh ? "最大输出 Token" : "Max Output"}</span>
                                <span />
                              </div>
                              {providerModels.map((entry) => (
                                <div key={entry.id} className="settings-model-row">
                                  <span className="settings-model-id mono" title={entry.id}>
                                    {entry.id}
                                  </span>
                                  <input
                                    type="number"
                                    min={1024}
                                    placeholder={String(providerDefaultCtx)}
                                    value={entry.contextWindow ?? ""}
                                    aria-label={`${entry.id} contextWindow`}
                                    onChange={(e) => {
                                      const parsed = Number(e.target.value);
                                      const nextVal =
                                        e.target.value.trim() &&
                                        Number.isFinite(parsed) &&
                                        parsed > 0
                                          ? Math.round(parsed)
                                          : undefined;
                                      updateProviderModels(
                                        selectedProvider,
                                        providerModels,
                                        (list) =>
                                          list.map((m) =>
                                            m.id === entry.id
                                              ? { ...m, contextWindow: nextVal }
                                              : m,
                                          ),
                                      );
                                    }}
                                  />
                                  <input
                                    type="number"
                                    min={256}
                                    placeholder={String(providerDefaultOut)}
                                    value={entry.maxOutputTokens ?? ""}
                                    aria-label={`${entry.id} maxOutputTokens`}
                                    onChange={(e) => {
                                      const parsed = Number(e.target.value);
                                      const nextVal =
                                        e.target.value.trim() &&
                                        Number.isFinite(parsed) &&
                                        parsed > 0
                                          ? Math.round(parsed)
                                          : undefined;
                                      updateProviderModels(
                                        selectedProvider,
                                        providerModels,
                                        (list) =>
                                          list.map((m) =>
                                            m.id === entry.id
                                              ? { ...m, maxOutputTokens: nextVal }
                                              : m,
                                          ),
                                      );
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="icon-btn compact-icon-btn danger"
                                    title={isZh ? "移除模型" : "Remove model"}
                                    aria-label={isZh ? "移除模型" : "Remove model"}
                                    onClick={() =>
                                      updateProviderModels(
                                        selectedProvider,
                                        providerModels,
                                        (list) => list.filter((m) => m.id !== entry.id),
                                      )
                                    }
                                  >
                                    <TrashIcon size={13} />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {tab === "security" && (
                  <div className="settings-stack">
                    <h4 className="settings-section-title">
                      {isZh ? "工具权限策略 (permissions)" : "Permission Policies"}
                    </h4>
                    <div className="settings-grid">
                      {permissionFields.map((pf) => (
                        <label key={pf.key} className="settings-field">
                          <span>{pf.label}</span>
                          <FlatSelect
                            size="lg"
                            value={asString(permissionsMerged[pf.key], "ask")}
                            options={PERMISSION_POLICIES.map((pol) => ({ value: pol, label: pol }))}
                            onChange={(val) => setSectionField("permissions", pf.key, val)}
                          />
                        </label>
                      ))}
                    </div>

                    <label className="settings-field full">
                      <span>
                        {isZh
                          ? "永久外部访问目录 (allowedExternalRoots，每行一个；跨会话保留，shell 仍只读)"
                          : "Persistent External Access Roots (allowedExternalRoots, one per line; survives restarts, shell stays read-only)"}
                      </span>
                      <textarea
                        rows={3}
                        className="mono"
                        value={externalRootsText}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setExternalRootsText(raw);
                          const lines = raw
                            .split(/\r?\n/)
                            .map((s) => s.trim())
                            .filter(Boolean);
                          setSectionField("permissions", "allowedExternalRoots", lines);
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                            e.preventDefault();
                            e.stopPropagation();
                            const el = e.currentTarget;
                            const start = el.selectionStart;
                            const end = el.selectionEnd;
                            const next = `${externalRootsText.slice(0, start)}\n${externalRootsText.slice(end)}`;
                            setExternalRootsText(next);
                            const lines = next
                              .split(/\r?\n/)
                              .map((s) => s.trim())
                              .filter(Boolean);
                            setSectionField("permissions", "allowedExternalRoots", lines);
                            const nextPos = start + 1;
                            requestAnimationFrame(() => {
                              el.setSelectionRange(nextPos, nextPos);
                              if (nextPos === el.value.length) {
                                el.scrollTop = el.scrollHeight;
                              }
                            });
                          }
                        }}
                      />
                    </label>

                    <h4 className="settings-section-title">
                      {isZh ? "OS 沙箱配置 (sandbox)" : "OS Sandbox"}
                    </h4>
                    {data?.sandboxStatus && (
                      <p className="settings-hint">
                        {isZh ? "当前生效后端：" : "Effective backend: "}
                        <strong>{data.sandboxStatus.backend}</strong>
                        {data.sandboxStatus.platform === "win32" && (
                          <>
                            {" · MXC "}
                            <strong>
                              {data.sandboxStatus.mxcAvailable
                                ? isZh
                                  ? "已安装"
                                  : "installed"
                                : isZh
                                  ? "未安装（可选）"
                                  : "not installed (optional)"}
                            </strong>
                          </>
                        )}
                        {data.sandboxStatus.error && (
                          <>
                            {" · "}
                            <span className="settings-hint-error">{data.sandboxStatus.error}</span>
                          </>
                        )}
                      </p>
                    )}

                    <div className="settings-grid">
                      <label className="settings-field">
                        <span>{isZh ? "沙箱模式 (mode)" : "Sandbox Mode"}</span>
                        <FlatSelect
                          size="lg"
                          value={asString(sandboxMerged.mode, "off")}
                          options={SANDBOX_MODES.map((m) => ({ value: m, label: m }))}
                          onChange={(val) => setSectionField("sandbox", "mode", val)}
                        />
                      </label>

                      <label className="settings-field">
                        <span>{isZh ? "Docker 镜像 (dockerImage)" : "Docker Image"}</span>
                        <input
                          type="text"
                          value={asString(sandboxMerged.dockerImage, "node:22-slim")}
                          onChange={(e) =>
                            setSectionField("sandbox", "dockerImage", e.target.value)
                          }
                        />
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(sandboxMerged.allowNetwork, false)}
                          onChange={(e) =>
                            setSectionField("sandbox", "allowNetwork", e.target.checked)
                          }
                        />
                        <span>{isZh ? "允许沙箱内访问网络 (allowNetwork)" : "Allow Network"}</span>
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(sandboxMerged.failClosed, true)}
                          onChange={(e) =>
                            setSectionField("sandbox", "failClosed", e.target.checked)
                          }
                        />
                        <span>
                          {isZh
                            ? "沙箱不可用时拒绝降级执行 (failClosed)"
                            : "Fail closed if sandbox unavailable"}
                        </span>
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(sandboxMerged.mxcAllowPathReadOnly, true)}
                          onChange={(e) =>
                            setSectionField("sandbox", "mxcAllowPathReadOnly", e.target.checked)
                          }
                        />
                        <span>
                          {isZh
                            ? "MXC 自动只读放行系统 PATH 工具目录 (mxcAllowPathReadOnly)"
                            : "MXC auto-allow PATH directories read-only"}
                        </span>
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(sandboxMerged.mxcVirtualDrive, true)}
                          onChange={(e) =>
                            setSectionField("sandbox", "mxcVirtualDrive", e.target.checked)
                          }
                        />
                        <span>
                          {isZh
                            ? "MXC 自动映射虚拟盘隔离父目录 (mxcVirtualDrive, 防盘符根拦截)"
                            : "MXC virtual drive mapping via subst (prevents drive-root blocks)"}
                        </span>
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "MXC 虚拟挂载盘符 (mxcVirtualDriveLetter)"
                            : "MXC Virtual Drive Letter (mxcVirtualDriveLetter)"}
                        </span>
                        <FlatSelect
                          size="lg"
                          disabled={!asBoolean(sandboxMerged.mxcVirtualDrive, true)}
                          value={(() => {
                            const raw = asString(sandboxMerged.mxcVirtualDriveLetter, "")
                              .trim()
                              .replace(/[:\\/]+$/g, "")
                              .toUpperCase();
                            return /^[A-Z]$/.test(raw) ? raw : "auto";
                          })()}
                          options={[
                            {
                              value: "auto",
                              label: isZh ? "自动分配 (Z → M)" : "Auto (Z → M)",
                            },
                            ...MXC_DRIVE_LETTERS.map((letter) => ({
                              value: letter,
                              label: `${letter}:`,
                            })),
                          ]}
                          onChange={(val) =>
                            setSectionField("sandbox", "mxcVirtualDriveLetter", val)
                          }
                        />
                      </label>

                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(sandboxMerged.mxcAutoFallback, false)}
                          onChange={(e) =>
                            setSectionField("sandbox", "mxcAutoFallback", e.target.checked)
                          }
                        />
                        <span>
                          {isZh
                            ? "MXC 拦截时自动临时降级到宿主执行 (mxcAutoFallback)"
                            : "MXC auto-downgrade to host shell on sandbox block"}
                        </span>
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "Windows 隔离层级 (mxcContainment)"
                            : "Windows Containment (mxcContainment)"}
                        </span>
                        <FlatSelect
                          size="lg"
                          value={asString(sandboxMerged.mxcContainment, "process")}
                          options={MXC_CONTAINMENTS.map((c) => ({ value: c, label: c }))}
                          onChange={(val) => setSectionField("sandbox", "mxcContainment", val)}
                        />
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh ? "MXC 内部 Shell (mxcShell)" : "MXC Inner Shell (mxcShell)"}
                        </span>
                        <FlatSelect
                          size="lg"
                          value={asString(sandboxMerged.mxcShell, "pwsh")}
                          options={[
                            {
                              value: "pwsh",
                              label: isZh
                                ? "pwsh（优先 PowerShell 7，无则回退）"
                                : "pwsh (default, auto-fallback)",
                            },
                            { value: "powershell", label: "powershell (Windows PowerShell)" },
                            { value: "git-bash", label: "git-bash" },
                            { value: "cmd", label: "cmd" },
                          ]}
                          onChange={(val) => setSectionField("sandbox", "mxcShell", val)}
                        />
                      </label>

                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "MXC 执行器路径 (mxcExecPath)"
                            : "MXC Executor Path (mxcExecPath)"}
                        </span>
                        <input
                          type="text"
                          placeholder="wxc-exec.exe"
                          value={asString(sandboxMerged.mxcExecPath, "")}
                          onChange={(e) =>
                            setSectionField("sandbox", "mxcExecPath", e.target.value)
                          }
                        />
                      </label>
                    </div>

                    <details className="settings-hint">
                      <summary>
                        {isZh
                          ? "Windows 沙箱 (MXC) 是可选安装 —— 如何启用？"
                          : "Windows sandbox (MXC) is an optional install — how do I enable it?"}
                      </summary>
                      <div className="settings-hint-body">
                        {isZh ? (
                          <>
                            <p>
                              Windows 上的 <code>mxc</code> 后端使用 Microsoft Execution
                              Containers，在智能体进程之外强制执行策略，因此智能体无法通过修改配置放宽自身边界。
                              仅工作区可写，网络默认禁止。
                            </p>
                            <p>
                              <strong>它需要 Node 24.21+ 与可选的 MXC SDK</strong>
                              （约 119&nbsp;MB Windows 二进制），所以默认不安装。任选其一：
                            </p>
                            <ol>
                              <li>
                                在项目内安装：<code>pnpm add -D @microsoft/mxc-sdk</code>
                              </li>
                              <li>
                                把 <code>wxc-exec.exe</code> 放到
                                <code>&lt;ACODE_HOME&gt;/bin/</code>（默认{" "}
                                <code>~/.acode/bin/</code>）
                              </li>
                              <li>
                                在上面的 <code>mxcExecPath</code> 填入已有的
                                <code>wxc-exec.exe</code> 绝对路径
                              </li>
                            </ol>
                            <p>
                              <code>auto</code> 模式会按 bubblewrap → seatbelt → MXC → Docker
                              的顺序挑选可用后端；MXC 已安装时优先于
                              Docker，因为无需虚拟机或容器运行时。
                              未安装时自动跳过，不影响其他后端。
                            </p>
                          </>
                        ) : (
                          <>
                            <p>
                              The <code>mxc</code> backend on Windows uses Microsoft Execution
                              Containers, which enforce the policy outside the agent process — so
                              the agent cannot widen its own boundary by editing config. Only the
                              workspace is writable and network egress is denied by default.
                            </p>
                            <p>
                              <strong>It requires Node 24.21+ and the optional MXC SDK</strong>{" "}
                              (~119&nbsp;MB of Windows binaries), so it is not installed by default.
                              Pick one:
                            </p>
                            <ol>
                              <li>
                                Install it in the project:{" "}
                                <code>pnpm add -D @microsoft/mxc-sdk</code>
                              </li>
                              <li>
                                Drop <code>wxc-exec.exe</code> into{" "}
                                <code>&lt;ACODE_HOME&gt;/bin/</code> (usually{" "}
                                <code>~/.acode/bin/</code>)
                              </li>
                            </ol>
                            <p>
                              The <code>auto</code> mode probes bubblewrap → seatbelt → MXC →
                              Docker. MXC is preferred over Docker when present because it needs no
                              VM or container runtime; when absent it is skipped without affecting
                              the other backends.
                            </p>
                          </>
                        )}
                      </div>
                    </details>
                  </div>
                )}

                {tab === "context" && (
                  <div className="settings-stack">
                    <h4 className="settings-section-title">
                      {isZh ? "上下文管理 (context)" : "Context Management"}
                    </h4>
                    <div className="settings-grid">
                      <label className="settings-field">
                        <span>{isZh ? "上下文窗口 (contextWindow)" : "Context Window"}</span>
                        <input
                          type="number"
                          min={4096}
                          value={asNumber(contextMerged.contextWindow, 512000)}
                          onChange={(e) =>
                            setSectionField(
                              "context",
                              "contextWindow",
                              Number(e.target.value) || 512000,
                            )
                          }
                        />
                      </label>
                      <label className="settings-field">
                        <span>
                          {isZh ? "最大输出 Token (maxOutputTokens)" : "Max Output Tokens"}
                        </span>
                        <input
                          type="number"
                          min={256}
                          value={asNumber(contextMerged.maxOutputTokens, 16384)}
                          onChange={(e) =>
                            setSectionField(
                              "context",
                              "maxOutputTokens",
                              Number(e.target.value) || 16384,
                            )
                          }
                        />
                      </label>
                      <label className="settings-field">
                        <span>
                          {isZh ? "自动压缩阈值比例 (0.3-0.95)" : "Compaction Threshold (0.3-0.95)"}
                        </span>
                        <input
                          type="number"
                          step="0.05"
                          min={0.3}
                          max={0.95}
                          value={asNumber(contextMerged.compactionThresholdRatio, 0.78)}
                          onChange={(e) =>
                            setSectionField(
                              "context",
                              "compactionThresholdRatio",
                              Number(e.target.value) || 0.78,
                            )
                          }
                        />
                      </label>
                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "工具输出截断字节数 (toolOutputMaxBytes)"
                            : "Tool Output Max Bytes"}
                        </span>
                        <input
                          type="number"
                          min={512}
                          value={asNumber(contextMerged.toolOutputMaxBytes, 8192)}
                          onChange={(e) =>
                            setSectionField(
                              "context",
                              "toolOutputMaxBytes",
                              Number(e.target.value) || 8192,
                            )
                          }
                        />
                      </label>
                    </div>

                    <h4 className="settings-section-title">
                      {isZh ? "多层记忆 (memory)" : "Multi-Layer Memory"}
                    </h4>
                    <div className="settings-grid">
                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(memoryMerged.enabled, true)}
                          onChange={(e) => setSectionField("memory", "enabled", e.target.checked)}
                        />
                        <span>{isZh ? "启用记忆系统 (enabled)" : "Enable Memory"}</span>
                      </label>
                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(memoryMerged.autoRecall, true)}
                          onChange={(e) =>
                            setSectionField("memory", "autoRecall", e.target.checked)
                          }
                        />
                        <span>{isZh ? "自动 FTS5 召回 (autoRecall)" : "Auto Recall"}</span>
                      </label>
                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(memoryMerged.autoConsolidate, true)}
                          onChange={(e) =>
                            setSectionField("memory", "autoConsolidate", e.target.checked)
                          }
                        />
                        <span>
                          {isZh ? "压缩时自动沉淀长期记忆" : "Auto Consolidate on Compact"}
                        </span>
                      </label>
                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(memoryMerged.autoReorganize, true)}
                          onChange={(e) =>
                            setSectionField("memory", "autoReorganize", e.target.checked)
                          }
                        />
                        <span>
                          {isZh
                            ? "空闲/压缩后自动重整与清理过期记忆 (autoReorganize)"
                            : "Auto Reorganize & Prune Memories"}
                        </span>
                      </label>
                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "自动重整触发条数阈值 (reorganizeMinMemories)"
                            : "Auto-Reorganize Min Memories"}
                        </span>
                        <input
                          type="number"
                          min={3}
                          max={200}
                          value={asNumber(memoryMerged.reorganizeMinMemories, 20)}
                          onChange={(e) =>
                            setSectionField(
                              "memory",
                              "reorganizeMinMemories",
                              Number(e.target.value) || 20,
                            )
                          }
                        />
                      </label>
                      <label className="settings-field">
                        <span>
                          {isZh
                            ? "自动重整冷却时间（小时，reorganizeCooldownHours）"
                            : "Auto-Reorganize Cooldown (hours)"}
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={720}
                          value={asNumber(memoryMerged.reorganizeCooldownHours, 24)}
                          onChange={(e) =>
                            setSectionField(
                              "memory",
                              "reorganizeCooldownHours",
                              Math.max(0, Number(e.target.value) || 0),
                            )
                          }
                        />
                      </label>
                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={asBoolean(memoryMerged.loadWorkspaceInstructions, true)}
                          onChange={(e) =>
                            setSectionField("memory", "loadWorkspaceInstructions", e.target.checked)
                          }
                        />
                        <span>
                          {isZh ? "加载 AGENTS.md / CLAUDE.md" : "Load AGENTS.md / CLAUDE.md"}
                        </span>
                      </label>
                    </div>
                  </div>
                )}

                {tab === "subagents" && (
                  <div className="settings-grid">
                    <label className="settings-checkbox">
                      <input
                        type="checkbox"
                        checked={asBoolean(subAgentsMerged.enabled, true)}
                        onChange={(e) => setSectionField("subAgents", "enabled", e.target.checked)}
                      />
                      <span>{isZh ? "启用子智能体派生 (enabled)" : "Enable Sub-Agents"}</span>
                    </label>
                    <label className="settings-field">
                      <span>{isZh ? "最大嵌套深度 (maxDepth)" : "Max Depth"}</span>
                      <input
                        type="number"
                        min={0}
                        max={5}
                        value={asNumber(subAgentsMerged.maxDepth, 2)}
                        onChange={(e) =>
                          setSectionField("subAgents", "maxDepth", Number(e.target.value) || 0)
                        }
                      />
                    </label>
                    <label className="settings-field">
                      <span>{isZh ? "最大并发数 (maxConcurrent)" : "Max Concurrent"}</span>
                      <input
                        type="number"
                        min={1}
                        max={16}
                        value={asNumber(subAgentsMerged.maxConcurrent, 4)}
                        onChange={(e) =>
                          setSectionField("subAgents", "maxConcurrent", Number(e.target.value) || 1)
                        }
                      />
                    </label>
                    <label className="settings-field">
                      <span>{isZh ? "默认提供商 (defaultProvider)" : "Default Provider"}</span>
                      <input
                        type="text"
                        value={asString(subAgentsMerged.defaultProvider, "")}
                        placeholder={isZh ? "留空继承主会话" : "Inherit parent session"}
                        onChange={(e) =>
                          setSectionField("subAgents", "defaultProvider", e.target.value)
                        }
                      />
                    </label>
                    <label className="settings-field">
                      <span>{isZh ? "默认模型 (defaultModel)" : "Default Model"}</span>
                      <input
                        type="text"
                        value={asString(subAgentsMerged.defaultModel, "")}
                        placeholder={isZh ? "留空继承主会话" : "Inherit parent session"}
                        onChange={(e) =>
                          setSectionField("subAgents", "defaultModel", e.target.value)
                        }
                      />
                    </label>
                    <label className="settings-field">
                      <span>
                        {isZh ? "默认思考强度 (defaultThinkingLevel)" : "Default Thinking"}
                      </span>
                      <FlatSelect
                        size="lg"
                        value={asString(subAgentsMerged.defaultThinkingLevel, "")}
                        options={[
                          { value: "", label: isZh ? "继承主会话" : "Inherit" },
                          ...THINKING_LEVELS.map((lvl) => ({ value: lvl, label: lvl })),
                        ]}
                        onChange={(val) =>
                          setSectionField("subAgents", "defaultThinkingLevel", val)
                        }
                      />
                    </label>
                  </div>
                )}

                {tab === "plugins" && (
                  <div className="settings-stack">
                    <h4 className="settings-section-title">
                      {isZh ? "内置可选插件 (plugins)" : "Bundled Optional Plugins"}
                    </h4>
                    <p className="settings-hint">
                      {isZh
                        ? "新启用的插件保存后立即生效；停用已加载的插件将在下次重启或重新打开工作区后生效。"
                        : "Newly enabled plugins load immediately on save; disabling an already-loaded plugin takes effect on next restart or workspace reload."}
                    </p>

                    <div className="settings-plugin-list">
                      {BUNDLED_OPTIONAL_PLUGINS.map((plugin) => {
                        const isEnabled = configuredPluginsSet.has(plugin.id);
                        const isLoaded = loadedPluginsSet.has(plugin.id);
                        const rgStatus =
                          plugin.id === "ripgrep" ? data?.pluginStatus?.ripgrep : undefined;

                        return (
                          <div
                            key={plugin.id}
                            className={`settings-plugin-card${isEnabled ? " enabled" : ""}`}
                          >
                            <div className="settings-plugin-head">
                              <div className="settings-plugin-meta">
                                <span className="settings-plugin-title">
                                  <strong>{isZh ? plugin.labelZh : plugin.labelEn}</strong>
                                  <code className="settings-plugin-id mono">{plugin.id}</code>
                                </span>
                                {(isLoaded || rgStatus) && (
                                  <div className="settings-plugin-badges">
                                    {isLoaded && (
                                      <span className="pill success">
                                        {isZh ? "已加载" : "Loaded"}
                                      </span>
                                    )}
                                    {rgStatus && (
                                      <span
                                        className={`pill mono${rgStatus.available ? " accent" : ""}`}
                                        title={rgStatus.version ?? "rg not found in PATH"}
                                      >
                                        {rgStatus.available
                                          ? (rgStatus.version ?? "rg ok")
                                          : isZh
                                            ? "未检测到 rg"
                                            : "rg not found"}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                              <label
                                className="settings-switch"
                                title={
                                  isEnabled
                                    ? isZh
                                      ? "已启用"
                                      : "Enabled"
                                    : isZh
                                      ? "已停用"
                                      : "Disabled"
                                }
                              >
                                <input
                                  type="checkbox"
                                  role="switch"
                                  aria-checked={isEnabled}
                                  aria-label={
                                    isZh ? `启用 ${plugin.labelZh}` : `Enable ${plugin.labelEn}`
                                  }
                                  checked={isEnabled}
                                  onChange={(e) => togglePlugin(plugin.id, e.target.checked)}
                                />
                                <span className="settings-switch-track" aria-hidden="true">
                                  <span className="settings-switch-thumb" />
                                </span>
                              </label>
                            </div>

                            <p className="settings-plugin-desc">
                              {isZh ? plugin.descZh : plugin.descEn}
                            </p>

                            {plugin.id === "ptc" && isEnabled && (
                              <div className="settings-plugin-subconfig">
                                <div className="settings-plugin-subconfig-title">
                                  {isZh ? "PTC 沙箱配置 (ptc)" : "PTC Sandbox Settings (ptc)"}
                                </div>
                                <div className="settings-grid">
                                  <label className="settings-field">
                                    <span>
                                      {isZh ? "返回格式 (outputFormat)" : "Output Format"}
                                    </span>
                                    <FlatSelect
                                      size="lg"
                                      value={asString(ptcMerged.outputFormat, "json")}
                                      options={PTC_OUTPUT_FORMATS.map((fmt) => ({
                                        value: fmt,
                                        label: fmt,
                                      }))}
                                      onChange={(val) =>
                                        setSectionField("ptc", "outputFormat", val)
                                      }
                                    />
                                  </label>

                                  <label className="settings-field">
                                    <span>
                                      {isZh
                                        ? "单次最大工具调用数 (maxToolCalls)"
                                        : "Max Tool Calls (1-500)"}
                                    </span>
                                    <input
                                      type="number"
                                      min={1}
                                      max={500}
                                      placeholder="24"
                                      value={
                                        ptcMerged.maxToolCalls !== undefined
                                          ? asNumber(ptcMerged.maxToolCalls, 24)
                                          : ""
                                      }
                                      onChange={(e) => {
                                        const raw = e.target.value.trim();
                                        if (!raw) {
                                          setSectionField("ptc", "maxToolCalls", undefined);
                                          return;
                                        }
                                        const num = Number(raw);
                                        if (Number.isFinite(num) && num >= 1) {
                                          setSectionField(
                                            "ptc",
                                            "maxToolCalls",
                                            Math.min(500, Math.round(num)),
                                          );
                                        }
                                      }}
                                    />
                                  </label>

                                  <label className="settings-field">
                                    <span>
                                      {isZh
                                        ? "执行超时毫秒 (timeoutMs)"
                                        : "Timeout (ms, 100-300000)"}
                                    </span>
                                    <input
                                      type="number"
                                      min={100}
                                      max={300000}
                                      step={1000}
                                      placeholder="60000"
                                      value={
                                        ptcMerged.timeoutMs !== undefined
                                          ? asNumber(ptcMerged.timeoutMs, 60000)
                                          : ""
                                      }
                                      onChange={(e) => {
                                        const raw = e.target.value.trim();
                                        if (!raw) {
                                          setSectionField("ptc", "timeoutMs", undefined);
                                          return;
                                        }
                                        const num = Number(raw);
                                        if (Number.isFinite(num) && num >= 100) {
                                          setSectionField(
                                            "ptc",
                                            "timeoutMs",
                                            Math.min(300000, Math.round(num)),
                                          );
                                        }
                                      }}
                                    />
                                  </label>

                                  <label className="settings-field">
                                    <span>
                                      {isZh
                                        ? "内存上限 MB (memoryLimitMb)"
                                        : "Memory Limit (MB, 8-512)"}
                                    </span>
                                    <input
                                      type="number"
                                      min={8}
                                      max={512}
                                      placeholder="64"
                                      value={
                                        ptcMerged.memoryLimitMb !== undefined
                                          ? asNumber(ptcMerged.memoryLimitMb, 64)
                                          : ""
                                      }
                                      onChange={(e) => {
                                        const raw = e.target.value.trim();
                                        if (!raw) {
                                          setSectionField("ptc", "memoryLimitMb", undefined);
                                          return;
                                        }
                                        const num = Number(raw);
                                        if (Number.isFinite(num) && num >= 8) {
                                          setSectionField(
                                            "ptc",
                                            "memoryLimitMb",
                                            Math.min(512, Math.round(num)),
                                          );
                                        }
                                      }}
                                    />
                                  </label>
                                </div>

                                <div className="settings-field">
                                  <span>
                                    {isZh
                                      ? "允许桥接的权限分类 (allowedCategories)"
                                      : "Allowed Tool Categories (allowedCategories)"}
                                  </span>
                                  <div className="settings-pill-checks">
                                    {PTC_TOOL_CATEGORIES.map((cat) => {
                                      const active = ptcAllowedCategoriesSet.has(cat);
                                      return (
                                        <label
                                          key={cat}
                                          className={`settings-pill-check${active ? " active" : ""}`}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={active}
                                            onChange={(e) =>
                                              togglePtcCategory(cat, e.target.checked)
                                            }
                                          />
                                          {active && <CheckIcon size={11} />}
                                          <span className="mono">{cat}</span>
                                        </label>
                                      );
                                    })}
                                  </div>
                                </div>

                                <label className="settings-field">
                                  <span>
                                    {isZh
                                      ? "指定工具白名单 (allowedTools，逗号或换行分隔)"
                                      : "Explicit Tool Allowlist (allowedTools, comma or newline separated)"}
                                  </span>
                                  <input
                                    type="text"
                                    className="mono"
                                    placeholder={
                                      isZh
                                        ? "留空则按上方 allowedCategories 过滤，例如：read, glob, grep, rg"
                                        : "Leave empty to use allowedCategories, e.g. read, glob, grep, rg"
                                    }
                                    value={ptcAllowedToolsText}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      setPtcAllowedToolsText(raw);
                                      const parsed = raw
                                        .split(/[\s,]+/)
                                        .map((s) => s.trim())
                                        .filter(Boolean);
                                      setSectionField("ptc", "allowedTools", parsed);
                                    }}
                                  />
                                </label>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div className="settings-plugin-custom-section">
                      <h4 className="settings-section-title">
                        {isZh ? "自定义 / 外部插件" : "Custom / External Plugins"}
                      </h4>
                      <div className="settings-plugin-custom-add">
                        <input
                          type="text"
                          className="mono"
                          value={newPluginSpecifier}
                          placeholder={
                            isZh
                              ? "输入本地路径或包名，例如 ./plugins/my-plugin.js"
                              : "Local path or package specifier, e.g. ./plugins/my-plugin.js"
                          }
                          onChange={(e) => setNewPluginSpecifier(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleAddCustomPlugin();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={!newPluginSpecifier.trim()}
                          onClick={handleAddCustomPlugin}
                        >
                          <PlusIcon size={13} />
                          <span>{isZh ? "添加" : "Add"}</span>
                        </button>
                      </div>
                      {customPlugins.length > 0 && (
                        <div className="settings-plugin-custom-list">
                          {customPlugins.map((spec) => (
                            <div key={spec} className="settings-plugin-custom-row">
                              <code className="mono" title={spec}>
                                {spec}
                              </code>
                              <button
                                type="button"
                                className="icon-btn danger"
                                title={isZh ? "移除插件" : "Remove plugin"}
                                aria-label={isZh ? "移除插件" : "Remove plugin"}
                                onClick={() => togglePlugin(spec, false)}
                              >
                                <TrashIcon size={13} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {tab === "json" && (
                  <div className="settings-json-wrap">
                    <p className="settings-hint">
                      {isZh
                        ? "可直接编辑完整 JSON（含 mcpServers、plugins、skills.dirs、subAgents.roles 等所有配置项）。"
                        : "Edit raw config.json directly (including mcpServers, plugins, skills.dirs, subAgents.roles)."}
                    </p>
                    <textarea
                      className="settings-json-editor mono"
                      value={jsonText}
                      spellCheck={false}
                      onChange={(e) => {
                        setJsonText(e.target.value);
                        setError(null);
                        setNotice(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        const el = e.currentTarget;
                        const start = el.selectionStart;
                        const end = el.selectionEnd;
                        if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                          e.preventDefault();
                          e.stopPropagation();
                          const next = `${jsonText.slice(0, start)}  ${jsonText.slice(end)}`;
                          setJsonText(next);
                          setError(null);
                          setNotice(null);
                          const nextPos = start + 2;
                          requestAnimationFrame(() => {
                            el.setSelectionRange(nextPos, nextPos);
                          });
                          return;
                        }
                        if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                          e.preventDefault();
                          e.stopPropagation();
                          const lineStart =
                            start === 0 ? 0 : jsonText.lastIndexOf("\n", start - 1) + 1;
                          const currentLine = jsonText.slice(lineStart, start);
                          const baseIndent = /^[\t ]*/.exec(currentLine)?.[0] ?? "";
                          const trimmedBefore = currentLine.trimEnd();
                          const extraIndent =
                            trimmedBefore.endsWith("{") || trimmedBefore.endsWith("[") ? "  " : "";
                          const insert = `\n${baseIndent}${extraIndent}`;
                          const next = `${jsonText.slice(0, start)}${insert}${jsonText.slice(end)}`;
                          setJsonText(next);
                          setError(null);
                          setNotice(null);
                          const nextPos = start + insert.length;
                          requestAnimationFrame(() => {
                            el.setSelectionRange(nextPos, nextPos);
                            if (nextPos === el.value.length) {
                              el.scrollTop = el.scrollHeight;
                            }
                          });
                        }
                      }}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {(error || notice) && (
          <div className={`settings-feedback ${error ? "error" : "success"}`}>
            {error ?? notice}
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            {isZh ? "关闭" : "Close"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || saving}
            onClick={() => void handleSave()}
          >
            <SaveIcon size={14} />
            <span>{saving ? (isZh ? "保存中..." : "Saving...") : isZh ? "保存配置" : "Save"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
