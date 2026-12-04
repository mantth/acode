import { THINKING_LEVELS, thinkingLevelToBudgetTokens } from "../../core/types.js";
import type { AgentController, SlashCommand } from "../../plugins/types.js";
import { ansi, displayWidth, padEndDisplayWidth, truncateDisplayWidth } from "./ansi.js";

export interface SlashSuggestion {
  /** Display label shown in hint menu, e.g. "/models" or "/thinking high" */
  label: string;
  /** Optional usage hint, e.g. "[provider | --all | --remote]" */
  usage?: string;
  /** Short description */
  description: string;
  /** Text to insert when completing with Tab */
  completion: string;
}

export interface SlashSuggestionResult {
  items: SlashSuggestion[];
  totalMatched: number;
}

const TUI_EXTRA_COMMANDS: SlashCommand[] = [
  {
    name: "exit",
    aliases: ["quit"],
    description: "Exit ateam TUI cleanly",
    execute() {},
  },
];

function getSubArgSuggestions(
  cmdName: string,
  argPrefix: string,
  providers: string[],
): SlashSuggestion[] | null {
  const lower = argPrefix.toLowerCase();

  if (cmdName === "thinking" || cmdName === "think" || cmdName === "t") {
    const candidates: SlashSuggestion[] = [
      ...THINKING_LEVELS.map((lvl) => {
        const budget = thinkingLevelToBudgetTokens(lvl);
        return {
          label: `/${cmdName} ${lvl}`,
          description: budget ? `~${budget} budget tokens` : "Disable extended thinking",
          completion: `/${cmdName} ${lvl}`,
        };
      }),
      {
        label: `/${cmdName} next`,
        description: "Cycle to the next thinking level",
        completion: `/${cmdName} next`,
      },
    ];
    return candidates.filter((c) =>
      c.label
        .slice(cmdName.length + 2)
        .toLowerCase()
        .startsWith(lower),
    );
  }

  if (cmdName === "models") {
    const candidates: SlashSuggestion[] = [
      {
        label: "/models --all",
        description: "List models across all configured providers",
        completion: "/models --all",
      },
      {
        label: "/models --remote",
        description: "Fetch live models from provider API",
        completion: "/models --remote",
      },
      {
        label: "/models use ",
        usage: "<number>",
        description: "Switch to a numbered model from the last /models list",
        completion: "/models use ",
      },
      ...providers.map((p) => ({
        label: `/models ${p}`,
        description: `List models for provider "${p}"`,
        completion: `/models ${p}`,
      })),
    ];
    return candidates.filter((c) =>
      c.label.slice("/models ".length).toLowerCase().startsWith(lower),
    );
  }

  if (cmdName === "memory" || cmdName === "mem") {
    const candidates: SlashSuggestion[] = [
      {
        label: `/${cmdName} list`,
        description: "List visible memories",
        completion: `/${cmdName} list`,
      },
      {
        label: `/${cmdName} search `,
        usage: "<query>",
        description: "Full-text search memories",
        completion: `/${cmdName} search `,
      },
      {
        label: `/${cmdName} save session `,
        usage: "<text>",
        description: "Save L1 session-only memory",
        completion: `/${cmdName} save session `,
      },
      {
        label: `/${cmdName} save workspace `,
        usage: "<text>",
        description: "Save L2 project/workspace memory",
        completion: `/${cmdName} save workspace `,
      },
      {
        label: `/${cmdName} save global `,
        usage: "<text>",
        description: "Save L3 global user memory",
        completion: `/${cmdName} save global `,
      },
    ];
    return candidates.filter((c) =>
      c.label
        .slice(cmdName.length + 2)
        .toLowerCase()
        .startsWith(lower),
    );
  }

  if (cmdName === "skills" || cmdName === "skill") {
    const candidates: SlashSuggestion[] = [
      {
        label: `/${cmdName} list`,
        description: "List discovered skills (Tier 1 metadata)",
        completion: `/${cmdName} list`,
      },
      {
        label: `/${cmdName} reload`,
        description: "Rescan global and workspace skill directories",
        completion: `/${cmdName} reload`,
      },
      {
        label: `/${cmdName} show `,
        usage: "<name>",
        description: "Preview Tier 2 SKILL.md instructions and Tier 3 files",
        completion: `/${cmdName} show `,
      },
      {
        label: `/${cmdName} use `,
        usage: "<name>",
        description: "Pin a skill's Tier 2 instructions in current session",
        completion: `/${cmdName} use `,
      },
      {
        label: `/${cmdName} unload `,
        usage: "<name>",
        description: "Unpin a skill from current session",
        completion: `/${cmdName} unload `,
      },
    ];
    return candidates.filter((c) =>
      c.label
        .slice(cmdName.length + 2)
        .toLowerCase()
        .startsWith(lower),
    );
  }

  return null;
}

/**
 * Computes ranked slash command (and sub-argument) suggestions for the current input line.
 * Pure & UI-agnostic so both the default TUI and future GUI/Web frontends can share it.
 */
export function getSlashSuggestions(
  rawLine: string,
  commands: SlashCommand[],
  providers: string[] = [],
  maxItems = 10,
): SlashSuggestionResult {
  if (!rawLine.startsWith("/")) {
    return { items: [], totalMatched: 0 };
  }

  const allCommands = [...commands];
  const existingNames = new Set(allCommands.map((c) => c.name));
  for (const extra of TUI_EXTRA_COMMANDS) {
    if (!existingNames.has(extra.name)) {
      allCommands.push(extra);
    }
  }
  allCommands.sort((a, b) => a.name.localeCompare(b.name));

  const withoutSlash = rawLine.slice(1);
  const spaceIdx = withoutSlash.indexOf(" ");

  // Sub-argument hint stage (e.g. "/thinking " or "/models d")
  if (spaceIdx !== -1) {
    const cmdToken = withoutSlash.slice(0, spaceIdx).toLowerCase();
    const argPart = withoutSlash.slice(spaceIdx + 1).trimStart();

    const subHints = getSubArgSuggestions(cmdToken, argPart, providers);
    if (subHints && subHints.length > 0) {
      return {
        items: subHints.slice(0, maxItems),
        totalMatched: subHints.length,
      };
    }

    // Fallback: show usage hint for the matched command itself
    const matchedCmd = allCommands.find(
      (c) => c.name === cmdToken || (c.aliases ?? []).includes(cmdToken),
    );
    if (matchedCmd) {
      return {
        items: [
          {
            label: `/${matchedCmd.name}`,
            usage: matchedCmd.usage,
            description: matchedCmd.description,
            completion: `/${matchedCmd.name} `,
          },
        ],
        totalMatched: 1,
      };
    }
    return { items: [], totalMatched: 0 };
  }

  // Command-name matching stage (e.g. "/", "/m", "/th")
  const prefix = withoutSlash.toLowerCase();
  const scored: Array<{ rank: number; cmd: SlashCommand }> = [];

  for (const cmd of allCommands) {
    if (!prefix) {
      scored.push({ rank: 0, cmd });
      continue;
    }
    if (cmd.name.startsWith(prefix)) {
      scored.push({ rank: 0, cmd });
    } else if ((cmd.aliases ?? []).some((a) => a.startsWith(prefix))) {
      scored.push({ rank: 1, cmd });
    } else if (cmd.name.includes(prefix)) {
      scored.push({ rank: 2, cmd });
    }
  }

  // Only fall back to description substring match if no command name or alias matched
  if (prefix && scored.length === 0) {
    for (const cmd of allCommands) {
      if (cmd.description.toLowerCase().includes(prefix)) {
        scored.push({ rank: 3, cmd });
      }
    }
  }

  scored.sort((a, b) => a.rank - b.rank || a.cmd.name.localeCompare(b.cmd.name));

  const items: SlashSuggestion[] = scored.slice(0, maxItems).map(({ cmd }) => ({
    label: `/${cmd.name}`,
    usage: cmd.usage,
    description: cmd.description,
    completion: cmd.usage ? `/${cmd.name} ` : `/${cmd.name}`,
  }));

  return {
    items,
    totalMatched: scored.length,
  };
}

/**
 * Formats slash command suggestions into compact aligned single-row terminal lines.
 * Every returned line is guaranteed to fit strictly within `maxWidth` visual columns
 * (accounting for CJK double-width characters) so terminal soft-wrapping never breaks cursor math.
 */
export function formatSlashHintLines(
  result: SlashSuggestionResult,
  maxWidth = Math.min(process.stdout.columns || 88, 96),
): string[] {
  if (result.items.length === 0) return [];

  const safeWidth = Math.max(16, Math.floor(maxWidth));
  const innerBudget = safeWidth - 2; // 2-space left indent

  const leftTexts = result.items.map((item) =>
    item.usage ? `${item.label} ${item.usage}` : item.label,
  );
  const maxLeftCap = Math.max(10, Math.min(34, Math.floor(innerBudget * 0.52)));
  const naturalPad = Math.max(...leftTexts.map((t) => displayWidth(t)), 10) + 2;
  const padWidth = Math.min(maxLeftCap, naturalPad);

  const lines = result.items.map((item, idx) => {
    const rawLeft = leftTexts[idx] ?? item.label;
    const clippedLeft = truncateDisplayWidth(rawLeft, Math.max(8, padWidth - 2));
    const descBudget = innerBudget - padWidth;
    if (descBudget < 6) {
      return `  ${ansi.cyan(truncateDisplayWidth(rawLeft, innerBudget))}`;
    }
    const padded = padEndDisplayWidth(clippedLeft, padWidth);
    const desc = truncateDisplayWidth(item.description, descBudget);
    return `  ${ansi.cyan(padded)}${ansi.dim(desc)}`;
  });

  const hidden = result.totalMatched - result.items.length;
  const footerText =
    hidden > 0
      ? `... +${hidden} more (type to filter, Tab to complete, Esc to hide)`
      : "(Tab to complete, Esc to hide)";
  lines.push(`  ${ansi.gray(truncateDisplayWidth(footerText, innerBudget))}`);

  return lines;
}

/**
 * Creates a Node readline completer function for Tab completion of slash commands & arguments.
 */
export function createSlashCompleter(
  controller: AgentController,
): (line: string) => [string[], string] {
  return (line: string): [string[], string] => {
    if (!line.startsWith("/")) {
      return [[], line];
    }
    const result = getSlashSuggestions(
      line,
      controller.listCommands(),
      controller.listProviders(),
      30,
    );
    const allHits = result.items.map((item) => item.completion);
    const prefixHits = allHits.filter((h) => h.toLowerCase().startsWith(line.toLowerCase()));
    return [prefixHits.length > 0 ? prefixHits : allHits, line];
  };
}
