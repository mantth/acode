import {
  nextPermissionMode,
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  THINKING_LEVELS,
  type ThinkingLevel,
  thinkingLevelToBudgetTokens,
} from "../core/types.js";
import {
  getCommandDescription,
  LOCALES,
  type Locale,
  localeDisplayName,
  normalizeLocale,
  pickText,
  toggleLocale,
} from "../i18n/index.js";
import type { AgentPlugin } from "./types.js";

function permissionModeDescription(mode: PermissionMode, locale: Locale): string {
  switch (mode) {
    case "default":
      return pickText(
        locale,
        "Ask before writes, shell execution, network, and MCP (config defaults)",
        "写入、命令执行、网络与 MCP 操作前询问确认（遵循配置默认策略）",
      );
    case "read-only":
      return pickText(
        locale,
        "Allow workspace reads & read-only commands; deny writes/exec/network/MCP",
        "仅允许读取与工作区只读命令；拒绝写入、变更执行、网络与 MCP",
      );
    case "auto-edit":
      return pickText(
        locale,
        "Auto-approve workspace file edits & read-only commands; ask for shell/network/MCP",
        "自动允许工作区内文件编辑与只读命令；变更命令、网络与 MCP 仍询问",
      );
    case "full-auto":
      return pickText(
        locale,
        "Auto-approve all tools without confirmation prompts",
        "自动批准所有工具调用，无需交互确认",
      );
  }
}

/**
 * Built-in slash command plugin providing core session, model, memory, context, and MCP controls.
 * Works identically across TUI and any future GUI/Web frontend via AgentController.
 */
export const builtinCommandsPlugin: AgentPlugin = {
  name: "builtin-commands",
  version: "0.1.0",
  description:
    "Built-in slash commands for sessions, compaction, models, thinking, memory, and MCP",
  setup(api) {
    api.registerCommand({
      name: "help",
      aliases: ["h", "?"],
      description: "Show available slash commands and input tips",
      descriptionI18n: {
        zh: "显示可用斜杠命令与输入提示",
      },
      execute({ controller, print }) {
        const locale = controller.getLocale();
        const lines = controller.listCommands().map((c) => {
          const usage = c.usage ? ` ${c.usage}` : "";
          return `  /${c.name}${usage} — ${getCommandDescription(c, locale)}`;
        });
        print(
          locale === "zh"
            ? [
                "可用命令：",
                ...lines,
                "",
                "运行中控制（智能体执行期间）：",
                "  !steer <message>  — 注入中途纠偏指令，调整当前轮次方向",
                "  >> <message>      — 追加后续轮次任务到外层队列",
                "  Ctrl+C            — 中止当前轮次（空闲时连按两次退出）",
              ].join("\n")
            : [
                "Available commands:",
                ...lines,
                "",
                "Mid-turn controls (while agent is running):",
                "  !steer <message>  — Inject mid-turn steering to redirect the current turn",
                "  >> <message>      — Queue a follow-up turn for the outer loop",
                "  Ctrl+C            — Abort the current turn (press twice while idle to exit)",
              ].join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "lang",
      aliases: ["language", "locale"],
      description: "Inspect or switch UI language (en / zh)",
      descriptionI18n: {
        zh: "查看或切换界面语言（en / zh）",
      },
      usage: "[en | zh | toggle]",
      execute({ controller, args, print }) {
        const current = controller.getLocale();
        const raw = args.trim().toLowerCase();

        if (!raw) {
          const items = LOCALES.map((loc) => {
            const mark = loc === current ? "*" : " ";
            return `${mark} ${loc.padEnd(4, " ")} — ${localeDisplayName(loc, current)}`;
          });
          print(
            current === "zh"
              ? [
                  `当前界面语言：${localeDisplayName(current, current)}`,
                  ...items,
                  "",
                  "提示：运行 `/lang en` 切换到英文，`/lang zh` 切换到中文，或 `/lang toggle` 快速切换。",
                ].join("\n")
              : [
                  `Current UI language: ${localeDisplayName(current, current)}`,
                  ...items,
                  "",
                  "Tip: run `/lang zh` for Chinese, `/lang en` for English, or `/lang toggle` to switch.",
                ].join("\n"),
          );
          return;
        }

        if (raw === "toggle" || raw === "next" || raw === "switch") {
          const next = toggleLocale(current);
          controller.setLocale(next);
          print(
            pickText(
              next,
              `Switched UI language to ${localeDisplayName(next, next)}.`,
              `已切换界面语言为 ${localeDisplayName(next, next)}。`,
            ),
          );
          return;
        }

        const parsed = normalizeLocale(raw);
        if (!parsed) {
          print(
            pickText(
              current,
              `Invalid language "${args.trim()}". Available: ${LOCALES.join(", ")} (or "toggle")`,
              `无效的语言参数 "${args.trim()}"。可选值：${LOCALES.join(", ")}（或 "toggle"）`,
            ),
          );
          return;
        }

        controller.setLocale(parsed);
        print(
          pickText(
            parsed,
            `Switched UI language to ${localeDisplayName(parsed, parsed)}.`,
            `已切换界面语言为 ${localeDisplayName(parsed, parsed)}。`,
          ),
        );
      },
    });

    api.registerCommand({
      name: "status",
      description: "Show current isolated session, provider/model, thinking, tools, and MCP status",
      descriptionI18n: {
        zh: "显示当前会话、模型提供商、思考强度、工具与 MCP 状态",
      },
      execute({ controller, print }) {
        const locale = controller.getLocale();
        const s = controller.getSessionInfo();
        const mcps = controller.listMcpServers();
        const connectedMcps = mcps.filter((m) => m.connected).length;
        const thinking = controller.getThinkingLevel();
        const budget = thinkingLevelToBudgetTokens(thinking);
        const thinkingStr = budget ? `${thinking} (~${budget} tokens)` : thinking;
        const skillCount = controller.skills.list().length;
        const activeSkillCount = controller.skills.listActiveForSession(s.sessionId).length;
        const permissionMode = controller.getPermissionMode();
        const providerLabel = controller.getProviderDisplayName(s.provider);
        print(
          locale === "zh"
            ? [
                `会话:     ${s.sessionId} (${s.title})`,
                `工作区:   ${s.workspaceId}`,
                `提供商:   ${providerLabel}`,
                `当前模型: ${s.model}`,
                `思考强度: ${thinkingStr}`,
                `权限模式: ${permissionMode}`,
                `界面语言: ${localeDisplayName(locale, locale)}`,
                `消息统计: ${s.messageCount} (输入=${s.totalInputTokens}, 输出=${s.totalOutputTokens})`,
                `工具数量: ${controller.listTools().length} 已注册`,
                `技能数量: ${skillCount} 已发现 (${activeSkillCount} 已固定)`,
                `MCP 服务: ${connectedMcps}/${mcps.length} 已连接`,
              ].join("\n")
            : [
                `Session:     ${s.sessionId} (${s.title})`,
                `Workspace:   ${s.workspaceId}`,
                `Provider:    ${providerLabel}`,
                `Model:       ${s.model}`,
                `Thinking:    ${thinkingStr}`,
                `Permissions: ${permissionMode}`,
                `Language:    ${localeDisplayName(locale, locale)}`,
                `Messages:    ${s.messageCount} (in=${s.totalInputTokens}, out=${s.totalOutputTokens})`,
                `Tools:       ${controller.listTools().length} registered`,
                `Skills:      ${skillCount} discovered (${activeSkillCount} pinned)`,
                `MCP:         ${connectedMcps}/${mcps.length} connected`,
              ].join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "new",
      description: "Create and switch to a new isolated session",
      descriptionI18n: {
        zh: "创建并切换到新的独立会话",
      },
      usage: "[title]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const session = controller.createNewSession(args || undefined);
        print(
          pickText(
            locale,
            `Created new session: ${session.sessionId} (${session.title})`,
            `已创建新会话：${session.sessionId} (${session.title})`,
          ),
        );
      },
    });

    api.registerCommand({
      name: "sessions",
      aliases: ["ls"],
      description: "List sessions in the current workspace",
      descriptionI18n: {
        zh: "列出当前工作区的所有会话",
      },
      execute({ controller, print }) {
        const locale = controller.getLocale();
        const current = controller.getSessionInfo().sessionId;
        const sessions = controller.listSessions(20);
        if (sessions.length === 0) {
          print(pickText(locale, "No sessions in this workspace.", "当前工作区暂无会话。"));
          return;
        }
        const lines = sessions.map((s) => {
          const mark = s.sessionId === current ? "*" : " ";
          const countLabel =
            locale === "zh" ? `${s.messageCount} 条消息` : `${s.messageCount} msgs`;
          const providerLabel = controller.getProviderDisplayName(s.provider);
          return `${mark} ${s.sessionId}  [${countLabel}]  ${s.title}  (${providerLabel} · ${s.model})`;
        });
        print(lines.join("\n"));
      },
    });

    api.registerCommand({
      name: "switch",
      description: "Switch to an existing session ID in this workspace",
      descriptionI18n: {
        zh: "切换到当前工作区中的指定会话 ID",
      },
      usage: "<session-id>",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        if (!args) {
          print(pickText(locale, "Usage: /switch <session-id>", "用法：/switch <session-id>"));
          return;
        }
        const session = controller.switchSession(args);
        print(
          pickText(
            locale,
            `Switched to session: ${session.sessionId} (${session.title})`,
            `已切换到会话：${session.sessionId} (${session.title})`,
          ),
        );
      },
    });

    api.registerCommand({
      name: "fork",
      description: "Fork the current session branch into a new isolated session",
      descriptionI18n: {
        zh: "从当前会话分支派生出一个新会话",
      },
      usage: "[title]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const forked = controller.forkCurrentSession(args || undefined);
        print(
          pickText(
            locale,
            `Forked into new session: ${forked.sessionId} (${forked.title})`,
            `已派生新会话：${forked.sessionId} (${forked.title})`,
          ),
        );
      },
    });

    api.registerCommand({
      name: "undo",
      aliases: ["rewind", "checkpoints"],
      description: "List or undo file modification checkpoints in the current session",
      descriptionI18n: {
        zh: "查看或回滚当前会话中的文件修改检查点",
      },
      usage: "[list | <checkpointId>]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const trimmed = args.trim();
        if (trimmed === "list" || trimmed === "ls") {
          const cps = controller.listCheckpoints();
          if (cps.length === 0) {
            print(
              pickText(
                locale,
                "No file modification checkpoints recorded in this session yet.",
                "当前会话尚未记录任何文件修改检查点。",
              ),
            );
            return;
          }
          const lines = cps.map(
            (cp, i) =>
              `${i + 1}. ${cp.id}  [${cp.files.length} ${pickText(locale, "file(s)", "个文件")}]  ${cp.label}  (${cp.files.join(", ")})`,
          );
          print(
            [
              pickText(
                locale,
                "File checkpoints (oldest -> newest):",
                "文件修改检查点（旧 -> 新）：",
              ),
              ...lines,
              "",
              pickText(
                locale,
                "Tip: run `/undo` to revert the latest checkpoint or `/undo <id>` to rewind to a specific point.",
                "提示：运行 `/undo` 撤销最近一次修改，或 `/undo <id>` 回滚到指定检查点。",
              ),
            ].join("\n"),
          );
          return;
        }

        const result = controller.undoCheckpoint(trimmed || undefined);
        const ids = result.undoneCheckpoints.map((c) => c.id).join(", ");
        const parts: string[] = [
          pickText(
            locale,
            `Reverted ${result.undoneCheckpoints.length} checkpoint(s): ${ids}`,
            `已回滚 ${result.undoneCheckpoints.length} 个检查点：${ids}`,
          ),
        ];
        if (result.restoredFiles.length > 0) {
          parts.push(
            pickText(
              locale,
              `  Restored: ${result.restoredFiles.join(", ")}`,
              `  已恢复文件：${result.restoredFiles.join(", ")}`,
            ),
          );
        }
        if (result.deletedFiles.length > 0) {
          parts.push(
            pickText(
              locale,
              `  Removed newly created: ${result.deletedFiles.join(", ")}`,
              `  已删除新建文件：${result.deletedFiles.join(", ")}`,
            ),
          );
        }
        print(parts.join("\n"));
      },
    });

    api.registerCommand({
      name: "todos",
      aliases: ["todo", "plan"],
      description: "Show structured task checklist for the current session",
      descriptionI18n: {
        zh: "查看当前会话的结构化任务进度清单",
      },
      execute({ controller, print }) {
        const locale = controller.getLocale();
        const items = controller.getTodos();
        if (items.length === 0) {
          print(pickText(locale, "No tasks in the current session yet.", "当前会话暂无任务清单。"));
          return;
        }
        const completed = items.filter((i) => i.status === "completed").length;
        const inProgress = items.filter((i) => i.status === "in_progress").length;
        const header = pickText(
          locale,
          `Tasks (${completed}/${items.length} completed, ${inProgress} in progress):`,
          `任务清单（已完成 ${completed}/${items.length}，进行中 ${inProgress}）：`,
        );
        const lines = items.map((item) => {
          const mark =
            item.status === "completed"
              ? "[x]"
              : item.status === "in_progress"
                ? "[~]"
                : item.status === "cancelled"
                  ? "[-]"
                  : "[ ]";
          const prio = item.priority ? ` (${item.priority})` : "";
          return `${mark} ${item.id}: ${item.content}${prio}`;
        });
        print([header, ...lines].join("\n"));
      },
    });

    api.registerCommand({
      name: "compact",
      description: "Compact older messages in the current session non-destructively",
      descriptionI18n: {
        zh: "无损压缩当前会话中较早的上下文消息",
      },
      usage: "[focus instructions]",
      async execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const result = await controller.compact(args || undefined);
        if (!result.compacted) {
          print(
            pickText(
              locale,
              "Session is already compact (not enough older messages to summarize).",
              "当前会话已经足够精简（暂无可摘要的历史消息）。",
            ),
          );
          return;
        }
        const memNote =
          result.consolidatedMemoryCount && result.consolidatedMemoryCount > 0
            ? pickText(
                locale,
                ` (auto-consolidated ${result.consolidatedMemoryCount} durable memories)`,
                `（已自动沉淀 ${result.consolidatedMemoryCount} 条长期记忆）`,
              )
            : "";
        print(
          pickText(
            locale,
            `Compacted ${result.compactedEntryCount} entries${memNote}.\n\nSummary:\n${result.summary}`,
            `已压缩 ${result.compactedEntryCount} 条记录${memNote}。\n\n摘要：\n${result.summary}`,
          ),
        );
      },
    });

    let lastListedModels: Array<{ provider: string; id: string }> = [];

    api.registerCommand({
      name: "models",
      description: "List available models from config or fetch remotely from provider API",
      descriptionI18n: {
        zh: "列出已配置的可用模型，或从提供商 API 远程拉取模型列表",
      },
      usage: "[provider | --all | --remote [provider] | use <number>]",
      async execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const current = controller.getSessionInfo();
        const tokens = args.split(/\s+/).filter(Boolean);

        // Shortcut: /models use <number>
        if (tokens[0] === "use" && tokens[1]) {
          const idx = Number.parseInt(tokens[1], 10);
          const picked = Number.isInteger(idx) && idx >= 1 ? lastListedModels[idx - 1] : undefined;
          if (!picked) {
            print(
              pickText(
                locale,
                `Invalid model number "${tokens[1]}". Run /models first to see numbered options.`,
                `无效的模型编号 "${tokens[1]}"。请先运行 /models 查看编号列表。`,
              ),
            );
            return;
          }
          controller.setModel(picked.provider, picked.id);
          print(pickText(locale, `Switched model to ${picked.id}`, `已切换模型为 ${picked.id}`));
          return;
        }

        const showAll = tokens.includes("--all") || tokens.includes("-a") || tokens.includes("all");
        const fetchRemote =
          tokens.includes("--remote") || tokens.includes("-r") || tokens.includes("fetch");

        const explicitProvider = tokens.find(
          (t) =>
            t !== "--all" &&
            t !== "-a" &&
            t !== "all" &&
            t !== "--remote" &&
            t !== "-r" &&
            t !== "fetch",
        );

        const targetProvider = explicitProvider ?? (showAll ? undefined : current.provider);
        if (explicitProvider && !controller.listProviders().includes(explicitProvider)) {
          print(
            pickText(
              locale,
              `Unknown provider "${explicitProvider}". Available: ${controller.listProviders().join(", ")}`,
              `未知提供商 "${explicitProvider}"。可用提供商：${controller.listProviders().join(", ")}`,
            ),
          );
          return;
        }

        const models = await controller.listModels({
          provider: targetProvider,
          fetchRemote,
        });

        if (models.length === 0) {
          print(
            targetProvider
              ? pickText(
                  locale,
                  `No models configured for provider "${targetProvider}". Add "models" in config.json or run /models --remote ${targetProvider}.`,
                  `提供商 "${targetProvider}" 暂未配置模型。请在 config.json 中添加 "models"，或运行 /models --remote ${targetProvider}。`,
                )
              : pickText(locale, "No models configured.", "暂未配置任何模型。"),
          );
          return;
        }

        lastListedModels = models.map((m) => ({ provider: m.provider, id: m.id }));

        const lines = models.map((m, i) => {
          const active = m.provider === current.provider && m.id === current.model ? "*" : " ";
          const ctxStr = m.contextWindow ? ` ctx=${Math.round(m.contextWindow / 1000)}k` : "";
          const srcStr = m.source === "remote" ? pickText(locale, " [remote]", " [远程]") : "";
          const labelStr = m.label && m.label !== m.id ? ` (${m.label})` : "";
          const providerTag = targetProvider
            ? ""
            : ` [${controller.getProviderDisplayName(m.provider)}]`;
          return `${active} ${String(i + 1).padStart(2, " ")}. ${m.id}${providerTag}${labelStr}${ctxStr}${srcStr}`;
        });

        const allRemote = models.every((m) => m.source === "remote");
        const targetLabel = targetProvider
          ? controller.getProviderDisplayName(targetProvider)
          : undefined;
        const scopeTitle =
          locale === "zh"
            ? targetLabel
              ? `提供商 "${targetLabel}" 的模型列表${allRemote ? "（远程）" : fetchRemote ? "（本地配置 + 远程）" : "（本地配置）"}：`
              : `全部模型${fetchRemote ? "（本地配置 + 远程）" : ""}：`
            : targetLabel
              ? `Models for "${targetLabel}"${allRemote ? " (remote)" : fetchRemote ? " (config + remote)" : " (config)"}:`
              : `All models${fetchRemote ? " (config + remote)" : ""}:`;

        print(
          [
            scopeTitle,
            ...lines,
            "",
            pickText(
              locale,
              "Tip: run `/model <number>` or `/model <provider>/<model>` to switch. Use `/models --all` or `/models --remote` for more.",
              "提示：运行 `/model <编号>` 或 `/model <provider>/<model>` 切换模型。使用 `/models --all` 或 `/models --remote` 查看更多。",
            ),
          ].join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "model",
      description: "Inspect or switch provider and model",
      descriptionI18n: {
        zh: "查看或切换当前模型与提供商",
      },
      usage: "[number | provider/model | model]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const current = controller.getSessionInfo();
        if (!args) {
          print(
            pickText(
              locale,
              `Current model: ${current.model}\nTip: run /models to see configured models.`,
              `当前模型：${current.model}\n提示：运行 /models 查看已配置的模型列表。`,
            ),
          );
          return;
        }

        const trimmed = args.trim();

        // Allow selecting by index from last /models listing
        if (/^\d+$/.test(trimmed)) {
          const idx = Number.parseInt(trimmed, 10);
          const picked = idx >= 1 ? lastListedModels[idx - 1] : undefined;
          if (!picked) {
            print(
              pickText(
                locale,
                `No model #${trimmed} in last /models list. Run /models first.`,
                `上次 /models 列表中没有编号 #${trimmed}。请先运行 /models。`,
              ),
            );
            return;
          }
          controller.setModel(picked.provider, picked.id);
          print(pickText(locale, `Switched model to ${picked.id}`, `已切换模型为 ${picked.id}`));
          return;
        }

        const slashIdx = trimmed.indexOf("/");
        if (slashIdx !== -1) {
          const candidateProvider = trimmed.slice(0, slashIdx).trim();
          const restModel = trimmed.slice(slashIdx + 1).trim();
          // Only treat prefix as provider if it is actually a known provider (preserves OpenRouter org/model IDs)
          if (controller.listProviders().includes(candidateProvider) && restModel) {
            controller.setModel(candidateProvider, restModel);
            print(pickText(locale, `Switched model to ${restModel}`, `已切换模型为 ${restModel}`));
            return;
          }
        }

        controller.setModel(current.provider, trimmed);
        print(pickText(locale, `Switched model to ${trimmed}`, `已切换模型为 ${trimmed}`));
      },
    });

    api.registerCommand({
      name: "thinking",
      aliases: ["think", "t"],
      description: "Inspect or switch thinking/reasoning effort level",
      descriptionI18n: {
        zh: "查看或切换深度思考/推理强度等级",
      },
      usage: "[off | low | medium | high | xhigh | next]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const current = controller.getThinkingLevel();
        const arg = args.trim().toLowerCase();

        if (!arg) {
          const items = THINKING_LEVELS.map((lvl) => {
            const mark = lvl === current ? "*" : " ";
            const budget = thinkingLevelToBudgetTokens(lvl);
            const desc = budget
              ? pickText(locale, `~${budget} budget tokens`, `约 ${budget} 推理 token 预算`)
              : pickText(locale, "disabled", "关闭");
            return `${mark} ${lvl.padEnd(6, " ")} (${desc})`;
          });
          print(
            [
              pickText(locale, `Current thinking level: ${current}`, `当前思考强度：${current}`),
              ...items,
              "",
              pickText(
                locale,
                "Tip: `/thinking <level>` to switch or `/thinking next` to cycle.",
                "提示：运行 `/thinking <level>` 切换等级，或 `/thinking next` 循环切换。",
              ),
            ].join("\n"),
          );
          return;
        }

        if (arg === "next" || arg === "cycle") {
          const idx = THINKING_LEVELS.indexOf(current);
          const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length] ?? "off";
          controller.setThinkingLevel(next);
          print(
            pickText(
              locale,
              `Switched thinking level: ${current} -> ${next}`,
              `已切换思考强度：${current} -> ${next}`,
            ),
          );
          return;
        }

        if (!THINKING_LEVELS.includes(arg as ThinkingLevel)) {
          print(
            pickText(
              locale,
              `Invalid thinking level "${arg}". Available: ${THINKING_LEVELS.join(", ")} (or "next")`,
              `无效的思考强度 "${arg}"。可选值：${THINKING_LEVELS.join(", ")}（或 "next"）`,
            ),
          );
          return;
        }

        controller.setThinkingLevel(arg as ThinkingLevel);
        const budget = thinkingLevelToBudgetTokens(arg as ThinkingLevel);
        print(
          pickText(
            locale,
            `Switched thinking level to ${arg}${budget ? ` (~${budget} budget tokens)` : " (disabled)"}`,
            `已切换思考强度为 ${arg}${budget ? `（约 ${budget} 推理 token 预算）` : "（已关闭）"}`,
          ),
        );
      },
    });

    api.registerCommand({
      name: "mode",
      aliases: ["permissions", "perm"],
      description: "Inspect or switch tool permission mode",
      descriptionI18n: {
        zh: "查看或切换工具权限模式",
      },
      usage: "[default | read-only | auto-edit | full-auto | next]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const current = controller.getPermissionMode();
        const arg = args.trim().toLowerCase();

        if (!arg) {
          const eff = controller.getEffectivePermissions();
          const modeLines = PERMISSION_MODES.map((m) => {
            const mark = m === current ? "*" : " ";
            return `${mark} ${m.padEnd(10, " ")} ${permissionModeDescription(m, locale)}`;
          });
          const policySummary =
            locale === "zh"
              ? `生效策略: read=${eff.read}, write=${eff.write}, execute=${eff.execute}, executeReadOnly=${eff.executeReadOnly}, network=${eff.network}, mcp=${eff.mcp}, outsideRead=${eff.outsideWorkspaceRead}, outsideWrite=${eff.outsideWorkspaceWrite}`
              : `Effective: read=${eff.read}, write=${eff.write}, execute=${eff.execute}, executeReadOnly=${eff.executeReadOnly}, network=${eff.network}, mcp=${eff.mcp}, outsideRead=${eff.outsideWorkspaceRead}, outsideWrite=${eff.outsideWorkspaceWrite}`;
          print(
            [
              pickText(locale, `Current permission mode: ${current}`, `当前权限模式：${current}`),
              ...modeLines,
              "",
              policySummary,
              pickText(
                locale,
                "Tip: run `/mode <mode>` to switch, `/mode next` to cycle (or press Shift+Tab in TUI).",
                "提示：运行 `/mode <mode>` 切换模式，`/mode next` 循环切换（TUI 中可按 Shift+Tab）。",
              ),
            ].join("\n"),
          );
          return;
        }

        if (arg === "next" || arg === "cycle") {
          const next = nextPermissionMode(current);
          controller.setPermissionMode(next);
          print(
            pickText(
              locale,
              `Switched permission mode: ${current} -> ${next} (${permissionModeDescription(next, locale)})`,
              `已切换权限模式：${current} -> ${next}（${permissionModeDescription(next, locale)}）`,
            ),
          );
          return;
        }

        const resolved = normalizePermissionMode(arg);
        if (!resolved) {
          print(
            pickText(
              locale,
              `Invalid permission mode "${arg}". Available: ${PERMISSION_MODES.join(", ")} (or "next")`,
              `无效的权限模式 "${arg}"。可选值：${PERMISSION_MODES.join(", ")}（或 "next"）`,
            ),
          );
          return;
        }

        controller.setPermissionMode(resolved);
        print(
          pickText(
            locale,
            `Switched permission mode to ${resolved} (${permissionModeDescription(resolved, locale)})`,
            `已切换权限模式为 ${resolved}（${permissionModeDescription(resolved, locale)}）`,
          ),
        );
      },
    });

    api.registerCommand({
      name: "memory",
      aliases: ["mem"],
      description: "List, search, save, or groom/reorganize multi-layer memories",
      descriptionI18n: {
        zh: "查看、搜索、保存或重整多层持久化记忆",
      },
      usage: "[list | search <query> | save <session|workspace|global> <text> | groom]",
      async execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const s = controller.getSessionInfo();
        const scopeCtx = { workspaceId: s.workspaceId, sessionId: s.sessionId };
        const parts = args.split(/\s+/).filter(Boolean);
        const sub = parts[0] ?? "list";

        if (sub === "list") {
          const items = controller.memory.list(scopeCtx, { limit: 20 });
          if (items.length === 0) {
            print(
              pickText(locale, "No memories saved for this scope.", "当前作用域下暂无已保存记忆。"),
            );
            return;
          }
          print(
            items
              .map(
                (m) => `- [${m.id}] (${m.scope}/${m.category}, imp=${m.importance}) ${m.content}`,
              )
              .join("\n"),
          );
          return;
        }

        if (sub === "search") {
          const q = args.replace(/^search\s*/i, "").trim();
          const items = controller.memory.search(q, scopeCtx, { limit: 15 });
          if (items.length === 0) {
            print(pickText(locale, "No matching memories.", "未找到匹配的记忆。"));
            return;
          }
          print(items.map((m) => `- [${m.id}] (${m.scope}/${m.category}) ${m.content}`).join("\n"));
          return;
        }

        if (sub === "save") {
          const scope = parts[1];
          if (scope !== "session" && scope !== "workspace" && scope !== "global") {
            print(
              pickText(
                locale,
                "Usage: /memory save <session|workspace|global> <content>",
                "用法：/memory save <session|workspace|global> <内容>",
              ),
            );
            return;
          }
          const content = parts.slice(2).join(" ").trim();
          if (!content) {
            print(pickText(locale, "Memory content cannot be empty.", "记忆内容不能为空。"));
            return;
          }
          const saved = controller.memory.save({ scope, content }, scopeCtx);
          print(
            pickText(
              locale,
              `Saved ${saved.scope} memory [${saved.id}]: ${saved.content}`,
              `已保存 ${saved.scope} 记忆 [${saved.id}]：${saved.content}`,
            ),
          );
          return;
        }

        if (sub === "groom" || sub === "reorganize") {
          if (!controller.reorganizeMemories) {
            print(
              pickText(
                locale,
                "Memory reorganization is not supported by this runtime.",
                "当前运行时不支持记忆重整。",
              ),
            );
            return;
          }
          const result = await controller.reorganizeMemories();
          if (result.mergedCount === 0 && result.updatedCount === 0 && result.deletedCount === 0) {
            print(
              pickText(
                locale,
                `Inspected ${result.inspectedCount} memories — already clean, no changes needed.`,
                `已检查 ${result.inspectedCount} 条记忆，当前已足够整洁，无需调整。`,
              ),
            );
            return;
          }
          print(
            pickText(
              locale,
              `Reorganized ${result.inspectedCount} memories: ${result.mergedCount} merged, ${result.updatedCount} updated, ${result.deletedCount} removed.`,
              `已重整 ${result.inspectedCount} 条记忆：合并 ${result.mergedCount} 组，更新 ${result.updatedCount} 条，清理 ${result.deletedCount} 条。`,
            ),
          );
          return;
        }

        print(
          pickText(
            locale,
            "Usage: /memory [list | search <query> | save <session|workspace|global> <text> | groom]",
            "用法：/memory [list | search <query> | save <session|workspace|global> <text> | groom]",
          ),
        );
      },
    });

    api.registerCommand({
      name: "tools",
      description: "List all registered built-in, plugin, and MCP tools",
      descriptionI18n: {
        zh: "列出所有已注册的内置、插件及 MCP 工具",
      },
      execute({ controller, print }) {
        const tools = controller.listTools();
        print(
          tools
            .map((t) => `- ${t.name} [${t.category}] — ${t.description.slice(0, 90)}`)
            .join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "subagents",
      aliases: ["subs"],
      description: "List sub-agent sessions spawned from the current session",
      descriptionI18n: {
        zh: "列出当前会话派生的子智能体会话",
      },
      execute({ controller, print }) {
        const locale = controller.getLocale();
        const subs = controller.listSubAgents(30);
        if (subs.length === 0) {
          print(
            pickText(
              locale,
              "No sub-agent sessions spawned from this session yet.",
              "当前会话尚未派生任何子智能体。",
            ),
          );
          return;
        }
        print(
          subs
            .map(
              (s) =>
                `- ${s.sessionId}  [role=${s.role}, depth=${s.depth}, msgs=${s.messageCount}]  ${s.title}  (${controller.getProviderDisplayName(s.provider)} · ${s.model})`,
            )
            .join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "skills",
      aliases: ["skill"],
      description: "List, reload, inspect, or pin skills (progressive disclosure)",
      descriptionI18n: {
        zh: "查看、重载、预览或固定技能（渐进式加载）",
      },
      usage: "[reload | show <name> | use <name> | unload <name>]",
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const sessionId = controller.getSessionInfo().sessionId;
        const parts = args.split(/\s+/).filter(Boolean);
        const sub = (parts[0] ?? "list").toLowerCase();
        const target = parts.slice(1).join(" ").trim();

        if (sub === "list") {
          const all = controller.skills.list();
          if (all.length === 0) {
            print(
              pickText(
                locale,
                "No skills discovered. Place SKILL.md files under .acode/skills/<name>/SKILL.md or ~/.acode/skills/<name>/SKILL.md.",
                "未发现技能。请将 SKILL.md 放在 .acode/skills/<name>/SKILL.md 或 ~/.acode/skills/<name>/SKILL.md。",
              ),
            );
            return;
          }
          const activeSet = new Set(controller.skills.listActiveForSession(sessionId));
          const lines = all.map((s) => {
            const mark = activeSet.has(s.name) ? "*" : " ";
            const res =
              s.resourceFiles.length > 0
                ? pickText(
                    locale,
                    ` [${s.resourceFiles.length} files]`,
                    ` [${s.resourceFiles.length} 个文件]`,
                  )
                : "";
            return `${mark} ${s.name} (${s.scope}${res}) — ${s.description}`;
          });
          print(
            [
              pickText(
                locale,
                "Discovered skills (* = pinned in current session; others load progressively on demand):",
                "已发现的技能（* 表示当前会话已固定，其余按需渐进加载）：",
              ),
              ...lines,
            ].join("\n"),
          );
          return;
        }

        if (sub === "reload") {
          const reloaded = controller.skills.reload();
          print(
            pickText(
              locale,
              `Reloaded ${reloaded.length} skill(s).`,
              `已重新加载 ${reloaded.length} 个技能。`,
            ),
          );
          return;
        }

        if (sub === "show") {
          if (!target) {
            print(pickText(locale, "Usage: /skills show <name>", "用法：/skills show <name>"));
            return;
          }
          const loaded = controller.skills.loadInstructions(target);
          const resList =
            loaded.metadata.resourceFiles.length > 0
              ? `\n${pickText(locale, "Resources:", "附带资源：")}\n${loaded.metadata.resourceFiles.map((f) => `  - ${f}`).join("\n")}`
              : "";
          print(
            `${pickText(locale, "Skill:", "技能：")} ${loaded.metadata.name} (${loaded.metadata.scope})\n${pickText(locale, "File: ", "路径：")} ${loaded.metadata.filePath}${resList}\n\n${loaded.instructions}`,
          );
          return;
        }

        if (sub === "use" || sub === "load") {
          if (!target) {
            print(pickText(locale, "Usage: /skills use <name>", "用法：/skills use <name>"));
            return;
          }
          const loaded = controller.skills.activateForSession(sessionId, target);
          print(
            pickText(
              locale,
              `Pinned skill "${loaded.metadata.name}" into current session context (${loaded.instructions.length} chars, ${loaded.metadata.resourceFiles.length} bundled resource files).`,
              `已将技能 "${loaded.metadata.name}" 固定到当前会话上下文（${loaded.instructions.length} 字符，${loaded.metadata.resourceFiles.length} 个附带资源文件）。`,
            ),
          );
          return;
        }

        if (sub === "unload" || sub === "remove") {
          if (!target) {
            print(pickText(locale, "Usage: /skills unload <name>", "用法：/skills unload <name>"));
            return;
          }
          const removed = controller.skills.deactivateForSession(sessionId, target);
          print(
            removed
              ? pickText(
                  locale,
                  `Unpinned skill "${target}" from current session.`,
                  `已从当前会话取消固定技能 "${target}"。`,
                )
              : pickText(
                  locale,
                  `Skill "${target}" was not pinned in current session.`,
                  `当前会话未固定技能 "${target}"。`,
                ),
          );
          return;
        }

        print(
          pickText(
            locale,
            "Usage: /skills [list | reload | show <name> | use <name> | unload <name>]",
            "用法：/skills [list | reload | show <name> | use <name> | unload <name>]",
          ),
        );
      },
    });

    api.registerCommand({
      name: "mcp",
      description: "List connected MCP servers or reconnect/refresh them",
      descriptionI18n: {
        zh: "列出已连接的 MCP 服务，或手动重连/刷新 MCP 服务",
      },
      usage: "[reconnect [name] | refresh]",
      async execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const parts = args.trim().split(/\s+/).filter(Boolean);
        const sub = parts[0]?.toLowerCase();
        if (sub === "reconnect" || sub === "refresh" || sub === "reload") {
          const targetName = parts[1];
          if (!controller.reconnectMcpServer) {
            print(
              pickText(
                locale,
                "MCP reconnect is not supported by this runtime.",
                "当前运行时不支持手动重连 MCP 服务。",
              ),
            );
            return;
          }
          const updated = await controller.reconnectMcpServer(targetName);
          if (updated.length === 0) {
            print(pickText(locale, "No MCP servers configured.", "暂未配置 MCP 服务。"));
            return;
          }
          print(
            updated
              .map((m) => {
                const state = m.connected
                  ? pickText(locale, "connected", "已连接")
                  : pickText(
                      locale,
                      `error: ${m.error ?? "disconnected"}`,
                      `错误: ${m.error ?? "未连接"}`,
                    );
                const toolLabel = pickText(locale, `${m.toolCount} tools`, `${m.toolCount} 个工具`);
                return `- ${m.name} [${m.transport}] ${state} (${toolLabel})`;
              })
              .join("\n"),
          );
          return;
        }
        const servers = controller.listMcpServers();
        if (servers.length === 0) {
          print(
            pickText(
              locale,
              "No MCP servers configured. Add entries under mcpServers in .acode/config.json.",
              "暂未配置 MCP 服务。请在 .acode/config.json 的 mcpServers 中添加配置。",
            ),
          );
          return;
        }
        print(
          servers
            .map((m) => {
              const state = m.connected
                ? pickText(locale, "connected", "已连接")
                : pickText(
                    locale,
                    `error: ${m.error ?? "disconnected"}`,
                    `错误: ${m.error ?? "未连接"}`,
                  );
              const sess = m.sessionId ? ` session=${m.sessionId}` : "";
              const toolLabel = pickText(locale, `${m.toolCount} tools`, `${m.toolCount} 个工具`);
              return `- ${m.name} [${m.transport}] ${state} (${toolLabel}${sess})`;
            })
            .join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "allow-path",
      aliases: ["whitelist"],
      usage: "[add <path> | remove <path> | list | clear]",
      description:
        "Manage temporary whitelist for external files/directories outside the workspace",
      descriptionI18n: {
        zh: "管理工作区外部目录/文件的临时白名单（允许内置工具直接访问）",
      },
      execute({ controller, args, print }) {
        const locale = controller.getLocale();
        const trimmed = args.trim();
        if (
          !controller.listTemporaryExternalPaths ||
          !controller.addTemporaryExternalPath ||
          !controller.removeTemporaryExternalPath ||
          !controller.clearTemporaryExternalPaths
        ) {
          print(
            pickText(
              locale,
              "Temporary external path whitelist is not supported by this controller.",
              "当前控制器不支持临时外部路径白名单。",
            ),
          );
          return;
        }

        if (!trimmed || trimmed === "list") {
          const paths = controller.listTemporaryExternalPaths();
          if (paths.length === 0) {
            print(
              pickText(
                locale,
                "No temporary external paths whitelisted. Use /allow-path <path> to add a file or directory.",
                "暂无临时白名单外部路径。可使用 /allow-path <路径> 添加目录或文件。",
              ),
            );
            return;
          }
          print(
            [
              pickText(
                locale,
                `Temporary external whitelist (${paths.length}):`,
                `当前临时外部白名单（${paths.length} 项）：`,
              ),
              ...paths.map((p) => `  - ${p}`),
            ].join("\n"),
          );
          return;
        }

        if (trimmed === "clear") {
          controller.clearTemporaryExternalPaths();
          print(
            pickText(
              locale,
              "Cleared temporary external path whitelist.",
              "已清空临时外部路径白名单。",
            ),
          );
          return;
        }

        if (
          trimmed.startsWith("remove ") ||
          trimmed.startsWith("rm ") ||
          trimmed.startsWith("del ")
        ) {
          const target = trimmed.replace(/^(?:remove|rm|del)\s+/, "").trim();
          if (!target) {
            print(
              pickText(
                locale,
                "Usage: /allow-path remove <path>",
                "用法: /allow-path remove <路径>",
              ),
            );
            return;
          }
          const removed = controller.removeTemporaryExternalPath(target);
          print(
            removed
              ? pickText(
                  locale,
                  `Removed from temporary whitelist: ${target}`,
                  `已从临时白名单移除: ${target}`,
                )
              : pickText(
                  locale,
                  `Path not in temporary whitelist: ${target}`,
                  `临时白名单中未找到: ${target}`,
                ),
          );
          return;
        }

        const target = trimmed.startsWith("add ") ? trimmed.slice(4).trim() : trimmed;
        const added = controller.addTemporaryExternalPath(target);
        print(
          pickText(
            locale,
            `Added to temporary external whitelist: ${added}`,
            `已加入临时外部白名单（后续内置工具可直接访问）: ${added}`,
          ),
        );
      },
    });
  },
};
