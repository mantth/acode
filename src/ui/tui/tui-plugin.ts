import {
  createInterface,
  emitKeypressEvents,
  type Key,
  type Interface as ReadlineInterface,
} from "node:readline";
import type { AgentEvent, ToolApprovalDecision, ToolApprovalRequest } from "../../core/types.js";
import type { AgentController, AgentPlugin, FrontendAdapter } from "../../plugins/types.js";
import { ansi, horizontalRule, truncateInline } from "./ansi.js";
import { createSlashCompleter, formatSlashHintLines, getSlashSuggestions } from "./slash-hints.js";

export interface TuiFrontendOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

const PROMPT_PLAIN = "ateam> ";

/**
 * Approximates terminal display width for cursor column restoration (wide CJK chars = 2 cols).
 */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0x20000 && code <= 0x3fffd)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/**
 * Lightweight native terminal TUI frontend (zero React/Ink, pi-tui inspired).
 * Registered as the default "tui" FrontendAdapter plugin; GUI/Web frontends implement
 * the exact same FrontendAdapter interface over AgentController + AgentEventBus.
 */
export class TuiFrontendAdapter implements FrontendAdapter {
  readonly name = "tui";
  readonly description = "Lightweight native terminal TUI with streaming, steering, and approvals";

  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private rl: ReadlineInterface | null = null;
  private unsubscribe: (() => void) | null = null;
  private keypressListener: ((str: string, key?: Key) => void) | null = null;
  private pendingApprovalResolver: ((answer: string) => void) | null = null;
  private inThinking = false;
  private inAssistantText = false;
  private lastInterruptAt = 0;
  private renderedHintLines = 0;

  constructor(options: TuiFrontendOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
  }

  private write(text: string): void {
    this.output.write(text);
  }

  private writeLine(text = ""): void {
    this.output.write(`${text}\n`);
  }

  private clearSlashHints(): void {
    if (this.renderedHintLines <= 0) return;
    // Clear everything below current cursor line without moving cursor
    this.write("\x1b[J");
    this.renderedHintLines = 0;
  }

  private renderSlashHints(controller: AgentController, rl: ReadlineInterface): void {
    const line = rl.line;
    if (!line.startsWith("/")) {
      this.clearSlashHints();
      return;
    }

    const result = getSlashSuggestions(
      line,
      controller.listCommands(),
      controller.listProviders(),
      8,
    );
    const hintLines = formatSlashHintLines(result);

    // Clear previous hints below current line
    this.write("\x1b[J");

    if (hintLines.length === 0) {
      this.renderedHintLines = 0;
      return;
    }

    for (const h of hintLines) {
      this.write(`\r\n\x1b[K${h}`);
    }

    // Move back up to the prompt line and restore horizontal cursor column
    const col = displayWidth(PROMPT_PLAIN) + displayWidth(line.slice(0, rl.cursor)) + 1;
    this.write(`\x1b[${hintLines.length}A\x1b[${col}G`);
    this.renderedHintLines = hintLines.length;
  }

  async start(controller: AgentController): Promise<void> {
    this.printBanner(controller);

    this.unsubscribe = controller.eventBus.subscribe((event) => {
      this.renderEvent(event);
    });

    controller.setApprovalHandler((req) => this.askApproval(req));

    const isTTY = Boolean((this.input as NodeJS.ReadStream).isTTY);
    const rl = createInterface({
      input: this.input,
      output: this.output,
      terminal: isTTY,
      prompt: `${ansi.cyan("ateam>")} `,
      completer: createSlashCompleter(controller),
    });
    this.rl = rl;

    if (isTTY) {
      emitKeypressEvents(this.input, rl);
      const onKeypress = (_str: string, key?: Key) => {
        if (this.pendingApprovalResolver || controller.isRunning()) return;
        if (key?.name === "return" || key?.name === "enter") {
          this.clearSlashHints();
          return;
        }
        if (key?.name === "escape") {
          this.clearSlashHints();
          return;
        }
        queueMicrotask(() => {
          if (this.rl && !this.pendingApprovalResolver && !controller.isRunning()) {
            this.renderSlashHints(controller, this.rl);
          }
        });
      };
      this.keypressListener = onKeypress;
      this.input.on("keypress", onKeypress);
    }

    await new Promise<void>((resolve) => {
      rl.on("SIGINT", () => {
        this.clearSlashHints();
        if (this.pendingApprovalResolver) {
          const r = this.pendingApprovalResolver;
          this.pendingApprovalResolver = null;
          r("n");
          return;
        }
        if (controller.isRunning()) {
          this.writeLine(`\n${ansi.yellow("[Aborting current turn...]")}`);
          controller.abort();
          return;
        }
        const now = Date.now();
        if (now - this.lastInterruptAt < 1500) {
          this.writeLine(`\n${ansi.dim("Goodbye.")}`);
          rl.close();
          return;
        }
        this.lastInterruptAt = now;
        this.writeLine(`\n${ansi.dim("Press Ctrl+C again to exit, or type /exit.")}`);
        rl.prompt();
      });

      rl.on("line", (rawLine) => {
        this.clearSlashHints();

        // Intercept answer when waiting for a tool permission decision
        if (this.pendingApprovalResolver) {
          const resolveApproval = this.pendingApprovalResolver;
          this.pendingApprovalResolver = null;
          resolveApproval(rawLine.trim().toLowerCase());
          return;
        }

        const line = rawLine.trim();
        if (!line) {
          if (!controller.isRunning()) rl.prompt();
          return;
        }

        if (line === "/exit" || line === "/quit") {
          rl.close();
          return;
        }

        // Mid-turn steering & follow-up controls while agent is actively running
        if (controller.isRunning()) {
          if (line.startsWith("!steer ")) {
            const msg = line.slice(7).trim();
            controller.steer(msg);
            this.writeLine(ansi.magenta(`[steering queued] ${truncateInline(msg, 80)}`));
            return;
          }
          if (line.startsWith(">>")) {
            const msg = line.slice(2).trim();
            controller.followUp(msg);
            this.writeLine(ansi.blue(`[follow-up queued] ${truncateInline(msg, 80)}`));
            return;
          }
          // Default behavior while busy: treat plain input as mid-turn steering (pi-style)
          controller.steer(line);
          this.writeLine(ansi.magenta(`[steering queued] ${truncateInline(line, 80)}`));
          return;
        }

        // Bare "/" submitted: print slash command suggestions cleanly
        if (line === "/") {
          const result = getSlashSuggestions(
            "/",
            controller.listCommands(),
            controller.listProviders(),
            20,
          );
          for (const h of formatSlashHintLines(result)) {
            this.writeLine(h);
          }
          rl.prompt();
          return;
        }

        // Idle: slash command or new prompt
        void (async () => {
          try {
            if (line.startsWith("/")) {
              await controller.runCommand(line, (msg) => this.writeLine(msg));
            } else {
              await controller.prompt(line);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.writeLine(ansi.red(`Error: ${msg}`));
          } finally {
            if (this.rl) {
              this.rl.prompt();
            }
          }
        })();
      });

      rl.on("close", () => {
        this.clearSlashHints();
        resolve();
      });

      rl.prompt();
    });

    await this.stop();
  }

  async stop(): Promise<void> {
    this.clearSlashHints();
    if (this.keypressListener) {
      this.input.off("keypress", this.keypressListener);
      this.keypressListener = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }

  private printBanner(controller: AgentController): void {
    const info = controller.getSessionInfo();
    const mcps = controller.listMcpServers();
    const mcpConnected = mcps.filter((m) => m.connected).length;
    this.writeLine(horizontalRule());
    this.writeLine(
      `${ansi.bold(ansi.cyan("ateam"))} ${ansi.dim("— A Simple General-Purpose Agent")}`,
    );
    this.writeLine(
      `${ansi.dim("Session:")} ${info.sessionId}  ${ansi.dim("Model:")} ${info.provider}/${info.model}  ${ansi.dim("Thinking:")} ${controller.getThinkingLevel()}  ${ansi.dim("Tools:")} ${controller.listTools().length}  ${ansi.dim("MCP:")} ${mcpConnected}/${mcps.length}`,
    );
    this.writeLine(
      ansi.dim(
        "Type /help for commands. While busy: type to steer, '>> msg' to queue follow-up, Ctrl+C to abort.",
      ),
    );
    this.writeLine(horizontalRule());
  }

  private async askApproval(req: ToolApprovalRequest): Promise<ToolApprovalDecision> {
    this.flushTextState();
    this.writeLine("");
    this.writeLine(
      `${ansi.yellow("⚠ Tool Approval Required:")} ${ansi.bold(req.toolName)} ${ansi.dim(`[${req.category}]`)}`,
    );
    this.writeLine(ansi.dim(`  Args: ${truncateInline(JSON.stringify(req.args), 160)}`));
    this.write(ansi.yellow("  Allow? [y]es / [s]ession / [n]o: "));

    const answer = await new Promise<string>((resolve) => {
      this.pendingApprovalResolver = resolve;
    });

    if (answer === "s" || answer === "session" || answer === "a" || answer === "always") {
      return "allow_session";
    }
    if (answer === "y" || answer === "yes" || answer === "") {
      return "allow";
    }
    return "deny";
  }

  private flushTextState(): void {
    if (this.inThinking || this.inAssistantText) {
      this.writeLine("");
      this.inThinking = false;
      this.inAssistantText = false;
    }
  }

  private renderEvent(event: AgentEvent): void {
    switch (event.type) {
      case "turn_start":
        this.writeLine("");
        break;

      case "thinking_delta":
        if (!this.inThinking) {
          this.flushTextState();
          this.write(ansi.dim(ansi.italic("[thinking] ")));
          this.inThinking = true;
        }
        this.write(ansi.dim(ansi.italic(event.delta)));
        break;

      case "message_delta":
        if (this.inThinking) {
          this.writeLine("");
          this.inThinking = false;
        }
        this.inAssistantText = true;
        this.write(event.delta);
        break;

      case "message_end":
        this.flushTextState();
        break;

      case "tool_start":
        this.flushTextState();
        this.writeLine(
          `${ansi.cyan("⚙")} ${ansi.bold(event.toolName)} ${ansi.dim(truncateInline(JSON.stringify(event.args), 100))}`,
        );
        break;

      case "tool_end": {
        const icon = event.result.isError ? ansi.red("✗") : ansi.green("✓");
        const truncBadge = event.result.truncated ? ansi.yellow(" [truncated]") : "";
        const preview = truncateInline(event.result.content, 110);
        this.writeLine(
          `  ${icon} ${ansi.dim(`${event.durationMs}ms`)}${truncBadge} ${ansi.gray(preview)}`,
        );
        break;
      }

      case "steering_injected":
        this.flushTextState();
        this.writeLine(
          ansi.magenta(
            `↳ Steering injected${event.skippedToolCalls > 0 ? ` (skipped ${event.skippedToolCalls} pending tool calls)` : ""}`,
          ),
        );
        break;

      case "compaction_start":
        this.flushTextState();
        this.writeLine(ansi.yellow(`⟳ Compacting session context (${event.reason})...`));
        break;

      case "compaction_end": {
        const memInfo =
          event.consolidatedMemoryCount && event.consolidatedMemoryCount > 0
            ? `, +${event.consolidatedMemoryCount} memories consolidated`
            : "";
        this.writeLine(
          ansi.yellow(
            `✓ Compacted ${event.compactedEntryCount} entries (summary: ${event.summaryLength} chars${memInfo})`,
          ),
        );
        break;
      }

      case "subagent_start":
        this.flushTextState();
        this.writeLine(
          `${ansi.blue("↳ Sub-agent started:")} ${ansi.bold(event.role)} ${ansi.dim(`(${event.subSessionId}, depth=${event.depth}, ${event.provider}/${event.model})`)} — ${ansi.gray(truncateInline(event.task, 90))}`,
        );
        break;

      case "subagent_end": {
        const icon =
          event.stopReason === "error" || event.stopReason === "aborted"
            ? ansi.red("✗")
            : ansi.green("✓");
        const tokenInfo = event.usage ? `, tokens=${event.usage.totalTokens}` : "";
        this.writeLine(
          `  ${icon} ${ansi.blue("Sub-agent finished:")} ${event.role} ${ansi.dim(`(${event.subSessionId}, ${event.stopReason}, ${event.durationMs}ms${tokenInfo})`)}`,
        );
        break;
      }

      case "turn_end":
        if (event.usage) {
          const cacheInfo = event.usage.cacheReadTokens
            ? `, cache_read=${event.usage.cacheReadTokens}`
            : "";
          this.writeLine(
            ansi.gray(
              `[turn #${event.turnIndex} ${event.stopReason} | tokens: in=${event.usage.inputTokens}, out=${event.usage.outputTokens}${cacheInfo}]`,
            ),
          );
        }
        break;

      case "info":
        this.flushTextState();
        this.writeLine(ansi.blue(`ℹ ${event.message}`));
        break;

      case "error":
        this.flushTextState();
        this.writeLine(ansi.red(`✖ ${event.error}`));
        break;

      default:
        break;
    }
  }
}

export const defaultTuiPlugin: AgentPlugin = {
  name: "default-tui",
  version: "0.1.0",
  description: "Default native terminal TUI frontend adapter plugin",
  setup(api) {
    api.registerFrontend(new TuiFrontendAdapter());
  },
};
