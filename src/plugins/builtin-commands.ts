import { THINKING_LEVELS, type ThinkingLevel, thinkingLevelToBudgetTokens } from "../core/types.js";
import type { AgentPlugin } from "./types.js";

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
      execute({ controller, print }) {
        const lines = controller.listCommands().map((c) => {
          const usage = c.usage ? ` ${c.usage}` : "";
          return `  /${c.name}${usage} — ${c.description}`;
        });
        print(
          [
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
      name: "status",
      description: "Show current isolated session, provider/model, thinking, tools, and MCP status",
      execute({ controller, print }) {
        const s = controller.getSessionInfo();
        const mcps = controller.listMcpServers();
        const connectedMcps = mcps.filter((m) => m.connected).length;
        const thinking = controller.getThinkingLevel();
        const budget = thinkingLevelToBudgetTokens(thinking);
        const thinkingStr = budget ? `${thinking} (~${budget} tokens)` : thinking;
        const skillCount = controller.skills.list().length;
        const activeSkillCount = controller.skills.listActiveForSession(s.sessionId).length;
        print(
          [
            `Session:   ${s.sessionId} (${s.title})`,
            `Workspace: ${s.workspaceId}`,
            `Provider:  ${s.provider} / ${s.model}`,
            `Thinking:  ${thinkingStr}`,
            `Messages:  ${s.messageCount} (in=${s.totalInputTokens}, out=${s.totalOutputTokens})`,
            `Tools:     ${controller.listTools().length} registered`,
            `Skills:    ${skillCount} discovered (${activeSkillCount} pinned)`,
            `MCP:       ${connectedMcps}/${mcps.length} connected`,
          ].join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "new",
      description: "Create and switch to a new isolated session",
      usage: "[title]",
      execute({ controller, args, print }) {
        const session = controller.createNewSession(args || undefined);
        print(`Created new session: ${session.sessionId} (${session.title})`);
      },
    });

    api.registerCommand({
      name: "sessions",
      aliases: ["ls"],
      description: "List sessions in the current workspace",
      execute({ controller, print }) {
        const current = controller.getSessionInfo().sessionId;
        const sessions = controller.listSessions(20);
        if (sessions.length === 0) {
          print("No sessions in this workspace.");
          return;
        }
        const lines = sessions.map((s) => {
          const mark = s.sessionId === current ? "*" : " ";
          return `${mark} ${s.sessionId}  [${s.messageCount} msgs]  ${s.title}  (${s.provider}/${s.model})`;
        });
        print(lines.join("\n"));
      },
    });

    api.registerCommand({
      name: "switch",
      description: "Switch to an existing session ID in this workspace",
      usage: "<session-id>",
      execute({ controller, args, print }) {
        if (!args) {
          print("Usage: /switch <session-id>");
          return;
        }
        const session = controller.switchSession(args);
        print(`Switched to session: ${session.sessionId} (${session.title})`);
      },
    });

    api.registerCommand({
      name: "fork",
      description: "Fork the current session branch into a new isolated session",
      usage: "[title]",
      execute({ controller, args, print }) {
        const forked = controller.forkCurrentSession(args || undefined);
        print(`Forked into new session: ${forked.sessionId} (${forked.title})`);
      },
    });

    api.registerCommand({
      name: "compact",
      description: "Compact older messages in the current session non-destructively",
      usage: "[focus instructions]",
      async execute({ controller, args, print }) {
        const result = await controller.compact(args || undefined);
        if (!result.compacted) {
          print("Session is already compact (not enough older messages to summarize).");
          return;
        }
        const memNote =
          result.consolidatedMemoryCount && result.consolidatedMemoryCount > 0
            ? ` (auto-consolidated ${result.consolidatedMemoryCount} durable memories)`
            : "";
        print(
          `Compacted ${result.compactedEntryCount} entries${memNote}.\n\nSummary:\n${result.summary}`,
        );
      },
    });

    let lastListedModels: Array<{ provider: string; id: string }> = [];

    api.registerCommand({
      name: "models",
      description: "List available models from config or fetch remotely from provider API",
      usage: "[provider | --all | --remote [provider] | use <number>]",
      async execute({ controller, args, print }) {
        const current = controller.getSessionInfo();
        const tokens = args.split(/\s+/).filter(Boolean);

        // Shortcut: /models use <number>
        if (tokens[0] === "use" && tokens[1]) {
          const idx = Number.parseInt(tokens[1], 10);
          const picked = Number.isInteger(idx) && idx >= 1 ? lastListedModels[idx - 1] : undefined;
          if (!picked) {
            print(
              `Invalid model number "${tokens[1]}". Run /models first to see numbered options.`,
            );
            return;
          }
          controller.setModel(picked.provider, picked.id);
          print(`Switched model to ${picked.provider}/${picked.id}`);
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
            `Unknown provider "${explicitProvider}". Available: ${controller.listProviders().join(", ")}`,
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
              ? `No models configured for provider "${targetProvider}". Add "models" in config.json or run /models --remote ${targetProvider}.`
              : "No models configured.",
          );
          return;
        }

        lastListedModels = models.map((m) => ({ provider: m.provider, id: m.id }));

        const lines = models.map((m, i) => {
          const active = m.provider === current.provider && m.id === current.model ? "*" : " ";
          const ctxStr = m.contextWindow ? ` ctx=${Math.round(m.contextWindow / 1000)}k` : "";
          const srcStr = m.source === "remote" ? " [remote]" : "";
          const labelStr = m.label && m.label !== m.id ? ` (${m.label})` : "";
          return `${active} ${String(i + 1).padStart(2, " ")}. ${m.provider}/${m.id}${labelStr}${ctxStr}${srcStr}`;
        });

        const allRemote = models.every((m) => m.source === "remote");
        const scopeTitle = targetProvider
          ? `Models for "${targetProvider}"${allRemote ? " (remote)" : fetchRemote ? " (config + remote)" : " (config)"}:`
          : `All models${fetchRemote ? " (config + remote)" : ""}:`;

        print(
          [
            scopeTitle,
            ...lines,
            "",
            "Tip: run `/model <number>` or `/model <provider>/<model>` to switch. Use `/models --all` or `/models --remote` for more.",
          ].join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "model",
      description: "Inspect or switch provider and model",
      usage: "[number | provider/model | model]",
      execute({ controller, args, print }) {
        const current = controller.getSessionInfo();
        if (!args) {
          print(
            `Current: ${current.provider}/${current.model}\nProviders: ${controller.listProviders().join(", ")}\nTip: run /models to see configured models.`,
          );
          return;
        }

        const trimmed = args.trim();

        // Allow selecting by index from last /models listing
        if (/^\d+$/.test(trimmed)) {
          const idx = Number.parseInt(trimmed, 10);
          const picked = idx >= 1 ? lastListedModels[idx - 1] : undefined;
          if (!picked) {
            print(`No model #${trimmed} in last /models list. Run /models first.`);
            return;
          }
          controller.setModel(picked.provider, picked.id);
          print(`Switched model to ${picked.provider}/${picked.id}`);
          return;
        }

        const slashIdx = trimmed.indexOf("/");
        if (slashIdx !== -1) {
          const candidateProvider = trimmed.slice(0, slashIdx).trim();
          const restModel = trimmed.slice(slashIdx + 1).trim();
          // Only treat prefix as provider if it is actually a known provider (preserves OpenRouter org/model IDs)
          if (controller.listProviders().includes(candidateProvider) && restModel) {
            controller.setModel(candidateProvider, restModel);
            print(`Switched model to ${candidateProvider}/${restModel}`);
            return;
          }
        }

        controller.setModel(current.provider, trimmed);
        print(`Switched model to ${current.provider}/${trimmed}`);
      },
    });

    api.registerCommand({
      name: "thinking",
      aliases: ["think", "t"],
      description: "Inspect or switch thinking/reasoning effort level",
      usage: "[off | low | medium | high | xhigh | next]",
      execute({ controller, args, print }) {
        const current = controller.getThinkingLevel();
        const arg = args.trim().toLowerCase();

        if (!arg) {
          const items = THINKING_LEVELS.map((lvl) => {
            const mark = lvl === current ? "*" : " ";
            const budget = thinkingLevelToBudgetTokens(lvl);
            const desc = budget ? `~${budget} budget tokens` : "disabled";
            return `${mark} ${lvl.padEnd(6, " ")} (${desc})`;
          });
          print(
            [
              `Current thinking level: ${current}`,
              ...items,
              "",
              "Tip: `/thinking <level>` to switch or `/thinking next` to cycle.",
            ].join("\n"),
          );
          return;
        }

        if (arg === "next" || arg === "cycle") {
          const idx = THINKING_LEVELS.indexOf(current);
          const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length] ?? "off";
          controller.setThinkingLevel(next);
          print(`Switched thinking level: ${current} -> ${next}`);
          return;
        }

        if (!THINKING_LEVELS.includes(arg as ThinkingLevel)) {
          print(
            `Invalid thinking level "${arg}". Available: ${THINKING_LEVELS.join(", ")} (or "next")`,
          );
          return;
        }

        controller.setThinkingLevel(arg as ThinkingLevel);
        const budget = thinkingLevelToBudgetTokens(arg as ThinkingLevel);
        print(
          `Switched thinking level to ${arg}${budget ? ` (~${budget} budget tokens)` : " (disabled)"}`,
        );
      },
    });

    api.registerCommand({
      name: "memory",
      aliases: ["mem"],
      description: "List, search, or save multi-layer memories",
      usage: "[list | search <query> | save <session|workspace|global> <text>]",
      execute({ controller, args, print }) {
        const s = controller.getSessionInfo();
        const scopeCtx = { workspaceId: s.workspaceId, sessionId: s.sessionId };
        const parts = args.split(/\s+/).filter(Boolean);
        const sub = parts[0] ?? "list";

        if (sub === "list") {
          const items = controller.memory.list(scopeCtx, { limit: 20 });
          if (items.length === 0) {
            print("No memories saved for this scope.");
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
            print("No matching memories.");
            return;
          }
          print(items.map((m) => `- [${m.id}] (${m.scope}/${m.category}) ${m.content}`).join("\n"));
          return;
        }

        if (sub === "save") {
          const scope = parts[1];
          if (scope !== "session" && scope !== "workspace" && scope !== "global") {
            print("Usage: /memory save <session|workspace|global> <content>");
            return;
          }
          const content = parts.slice(2).join(" ").trim();
          if (!content) {
            print("Memory content cannot be empty.");
            return;
          }
          const saved = controller.memory.save({ scope, content }, scopeCtx);
          print(`Saved ${saved.scope} memory [${saved.id}]: ${saved.content}`);
          return;
        }

        print("Usage: /memory [list | search <query> | save <session|workspace|global> <text>]");
      },
    });

    api.registerCommand({
      name: "tools",
      description: "List all registered built-in, plugin, and MCP tools",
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
      execute({ controller, print }) {
        const subs = controller.listSubAgents(30);
        if (subs.length === 0) {
          print("No sub-agent sessions spawned from this session yet.");
          return;
        }
        print(
          subs
            .map(
              (s) =>
                `- ${s.sessionId}  [role=${s.role}, depth=${s.depth}, msgs=${s.messageCount}]  ${s.title}  (${s.provider}/${s.model})`,
            )
            .join("\n"),
        );
      },
    });

    api.registerCommand({
      name: "skills",
      aliases: ["skill"],
      description: "List, reload, inspect, or pin skills (progressive disclosure)",
      usage: "[reload | show <name> | use <name> | unload <name>]",
      execute({ controller, args, print }) {
        const sessionId = controller.getSessionInfo().sessionId;
        const parts = args.split(/\s+/).filter(Boolean);
        const sub = (parts[0] ?? "list").toLowerCase();
        const target = parts.slice(1).join(" ").trim();

        if (sub === "list") {
          const all = controller.skills.list();
          if (all.length === 0) {
            print(
              "No skills discovered. Place SKILL.md files under .acode/skills/<name>/SKILL.md or ~/.acode/skills/<name>/SKILL.md.",
            );
            return;
          }
          const activeSet = new Set(controller.skills.listActiveForSession(sessionId));
          const lines = all.map((s) => {
            const mark = activeSet.has(s.name) ? "*" : " ";
            const res = s.resourceFiles.length > 0 ? ` [${s.resourceFiles.length} files]` : "";
            return `${mark} ${s.name} (${s.scope}${res}) — ${s.description}`;
          });
          print(
            [
              "Discovered skills (* = pinned in current session; others load progressively on demand):",
              ...lines,
            ].join("\n"),
          );
          return;
        }

        if (sub === "reload") {
          const reloaded = controller.skills.reload();
          print(`Reloaded ${reloaded.length} skill(s).`);
          return;
        }

        if (sub === "show") {
          if (!target) {
            print("Usage: /skills show <name>");
            return;
          }
          const loaded = controller.skills.loadInstructions(target);
          const resList =
            loaded.metadata.resourceFiles.length > 0
              ? `\nResources:\n${loaded.metadata.resourceFiles.map((f) => `  - ${f}`).join("\n")}`
              : "";
          print(
            `Skill: ${loaded.metadata.name} (${loaded.metadata.scope})\nFile:  ${loaded.metadata.filePath}${resList}\n\n${loaded.instructions}`,
          );
          return;
        }

        if (sub === "use" || sub === "load") {
          if (!target) {
            print("Usage: /skills use <name>");
            return;
          }
          const loaded = controller.skills.activateForSession(sessionId, target);
          print(
            `Pinned skill "${loaded.metadata.name}" into current session context (${loaded.instructions.length} chars, ${loaded.metadata.resourceFiles.length} bundled resource files).`,
          );
          return;
        }

        if (sub === "unload" || sub === "remove") {
          if (!target) {
            print("Usage: /skills unload <name>");
            return;
          }
          const removed = controller.skills.deactivateForSession(sessionId, target);
          print(
            removed
              ? `Unpinned skill "${target}" from current session.`
              : `Skill "${target}" was not pinned in current session.`,
          );
          return;
        }

        print("Usage: /skills [list | reload | show <name> | use <name> | unload <name>]");
      },
    });

    api.registerCommand({
      name: "mcp",
      description: "List connected MCP servers and their resolved transport mode",
      execute({ controller, print }) {
        const servers = controller.listMcpServers();
        if (servers.length === 0) {
          print("No MCP servers configured. Add entries under mcpServers in .acode/config.json.");
          return;
        }
        print(
          servers
            .map((m) => {
              const state = m.connected ? "connected" : `error: ${m.error ?? "disconnected"}`;
              const sess = m.sessionId ? ` session=${m.sessionId}` : "";
              return `- ${m.name} [${m.transport}] ${state} (${m.toolCount} tools${sess})`;
            })
            .join("\n"),
        );
      },
    });
  },
};
