import {
  createInterface,
  emitKeypressEvents,
  type Key,
  type Interface as ReadlineInterface,
} from "node:readline";
import type { AgentEvent, ToolApprovalDecision, ToolApprovalRequest } from "../../core/types.js";
import type { AgentController, AgentPlugin, FrontendAdapter } from "../../plugins/types.js";
import { ansi, displayWidth, horizontalRule, truncateInline } from "./ansi.js";
import { StreamingMarkdownRenderer } from "./markdown.js";
import { createSlashCompleter, formatSlashHintLines, getSlashSuggestions } from "./slash-hints.js";

export interface TuiFrontendOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Optional explicit color toggle for Markdown rendering (defaults to TTY detection) */
  color?: boolean;
}

const PROMPT_PLAIN = "ateam> ";

interface PromptGeometry {
  cols: number;
  rowsBelowCursor: number;
  endCol: number;
  cursorCol: number;
}

function computePromptGeometry(line: string, cursor: number, cols: number): PromptGeometry {
  const safeCols = Math.max(20, cols);
  const promptWidth = displayWidth(PROMPT_PLAIN);
  const totalWidth = promptWidth + displayWidth(line);
  const cursorOffset = promptWidth + displayWidth(line.slice(0, cursor));

  const lastRow = totalWidth > 0 ? Math.floor((totalWidth - 1) / safeCols) : 0;
  const cursorRow = Math.floor(cursorOffset / safeCols);
  const rowsBelowCursor = Math.max(0, lastRow - cursorRow);
  const endCol =
    totalWidth > 0 && totalWidth % safeCols === 0 ? safeCols : (totalWidth % safeCols) + 1;
  const cursorCol = (cursorOffset % safeCols) + 1;

  return {
    cols: safeCols,
    rowsBelowCursor,
    endCol,
    cursorCol,
  };
}

/**
 * Lightweight native terminal TUI frontend (zero React/Ink, pi-tui inspired).
 * Features streaming rich Markdown rendering, resize-safe slash command hints,
 * mid-turn steering, and interactive tool approvals.
 */
export class TuiFrontendAdapter implements FrontendAdapter {
  readonly name = "tui";
  readonly description =
    "Lightweight native terminal TUI with rich Markdown streaming, steering, and approvals";

  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly mdRenderer: StreamingMarkdownRenderer;

  private rl: ReadlineInterface | null = null;
  private unsubscribe: (() => void) | null = null;
  private keypressListener: ((str: string, key?: Key) => void) | null = null;
  private resizeListener: (() => void) | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingApprovalResolver: ((answer: string) => void) | null = null;

  private inThinking = false;
  private inAssistantText = false;
  private lastInterruptAt = 0;
  private renderedHintLines = 0;

  constructor(options: TuiFrontendOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.mdRenderer = new StreamingMarkdownRenderer({
      color: options.color,
      getWidth: () => this.getColumns(),
    });
  }

  private getColumns(): number {
    const outCols = (this.output as NodeJS.WriteStream).columns;
    return Math.max(20, outCols || process.stdout.columns || 80);
  }

  private getRows(): number {
    const outRows = (this.output as NodeJS.WriteStream).rows;
    return Math.max(8, outRows || process.stdout.rows || 24);
  }

  private write(text: string): void {
    this.output.write(text);
  }

  private writeLine(text = ""): void {
    this.output.write(`${text}\n`);
  }

  private clearSlashHints(): void {
    if (this.renderedHintLines <= 0) return;
    if (this.rl) {
      const geom = computePromptGeometry(this.rl.line, this.rl.cursor, this.getColumns());
      const down = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}B` : "";
      const up = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}A` : "";
      // Clear strictly after the end of the prompt line(s) so mid-line cursors never erase user text
      this.write(`${down}\x1b[${geom.endCol}G\x1b[J${up}\x1b[${geom.cursorCol}G`);
    } else {
      this.write("\x1b[J");
    }
    this.renderedHintLines = 0;
  }

  private renderSlashHints(controller: AgentController, rl: ReadlineInterface): void {
    const line = rl.line;
    if (!line.startsWith("/")) {
      this.clearSlashHints();
      return;
    }

    const cols = this.getColumns();
    const rows = this.getRows();
    const maxItems = Math.max(2, Math.min(8, rows - 5));

    const result = getSlashSuggestions(
      line,
      controller.listCommands(),
      controller.listProviders(),
      maxItems,
    );
    // Clamp strictly to cols - 1 so no hint line ever soft-wraps onto a second physical row
    const hintLines = formatSlashHintLines(result, Math.max(16, cols - 1));
    const geom = computePromptGeometry(line, rl.cursor, cols);

    const downSeq = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}B` : "";
    const upSeq = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}A` : "";
    const moveToPromptEnd = `${downSeq}\x1b[${geom.endCol}G`;

    if (hintLines.length === 0) {
      const restore = `${upSeq}\x1b[${geom.cursorCol}G`;
      this.write(`${moveToPromptEnd}\x1b[J${restore}`);
      this.renderedHintLines = 0;
      return;
    }

    // Build atomic frame so partial writes never flash or misalign the cursor
    let frame = `${moveToPromptEnd}\x1b[J`;
    for (const h of hintLines) {
      frame += `\r\n\x1b[K${h}`;
    }

    const upRows = hintLines.length + geom.rowsBelowCursor;
    frame += `\x1b[${upRows}A\x1b[${geom.cursorCol}G`;
    this.write(frame);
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

      // Re-clear & re-render hints cleanly whenever the terminal window is resized
      const onResize = () => {
        if (this.renderedHintLines > 0) {
          this.write("\x1b[J");
          this.renderedHintLines = 0;
        }
        if (this.resizeTimer) {
          clearTimeout(this.resizeTimer);
        }
        this.resizeTimer = setTimeout(() => {
          this.resizeTimer = null;
          if (!this.rl || this.pendingApprovalResolver || controller.isRunning()) return;
          if (this.rl.line.startsWith("/")) {
            this.renderSlashHints(controller, this.rl);
          }
        }, 40);
      };
      this.resizeListener = onResize;
      this.output.on("resize", onResize);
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
          for (const h of formatSlashHintLines(result, Math.max(16, this.getColumns() - 1))) {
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
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    if (this.resizeListener) {
      this.output.off("resize", this.resizeListener);
      this.resizeListener = null;
    }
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
    const ruleWidth = Math.min(this.getColumns(), 96);
    this.writeLine(horizontalRule(ruleWidth));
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
    this.writeLine(horizontalRule(ruleWidth));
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
    if (this.inThinking) {
      this.writeLine("");
      this.inThinking = false;
    }
    if (this.inAssistantText) {
      const remaining = this.mdRenderer.flush();
      if (remaining) {
        this.write(remaining);
      }
      this.inAssistantText = false;
    }
  }

  private renderEvent(event: AgentEvent): void {
    switch (event.type) {
      case "turn_start":
        this.mdRenderer.reset();
        this.writeLine("");
        break;

      case "thinking_delta":
        if (!this.inThinking) {
          this.flushTextState();
          this.writeLine(ansi.dim(ansi.italic("┄ thinking")));
          this.write(ansi.dim(ansi.italic("  ")));
          this.inThinking = true;
        }
        this.write(ansi.dim(ansi.italic(event.delta.replace(/\n/g, "\n  "))));
        break;

      case "message_delta": {
        if (this.inThinking) {
          this.writeLine("\n");
          this.inThinking = false;
        }
        this.inAssistantText = true;
        const rendered = this.mdRenderer.push(event.delta);
        if (rendered) {
          this.write(rendered);
        }
        break;
      }

      case "message_end":
        this.flushTextState();
        break;

      case "tool_start":
        this.flushTextState();
        this.writeLine(
          `${ansi.cyan("⚙")} ${ansi.bold(event.toolName)} ${ansi.dim(truncateInline(JSON.stringify(event.args), Math.max(40, this.getColumns() - 20)))}`,
        );
        break;

      case "tool_end": {
        const icon = event.result.isError ? ansi.red("✗") : ansi.green("✓");
        const truncBadge = event.result.truncated ? ansi.yellow(" [truncated]") : "";
        const preview = truncateInline(event.result.content, Math.max(40, this.getColumns() - 26));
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
