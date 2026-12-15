import {
  createInterface,
  emitKeypressEvents,
  type Key,
  type Interface as ReadlineInterface,
} from "node:readline";
import {
  type AgentEvent,
  nextPermissionMode,
  type PermissionMode,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type UserQuestionRequest,
  type UserQuestionResponse,
} from "../../core/types.js";
import { type Locale, pickText } from "../../i18n/index.js";
import type { AgentController, AgentPlugin, FrontendAdapter } from "../../plugins/types.js";
import {
  ansi,
  displayWidth,
  horizontalRule,
  stripAnsi,
  truncateDisplayWidth,
  truncateInline,
} from "./ansi.js";
import { getAtFileSuggestions } from "./file-hints.js";
import { StreamingMarkdownRenderer } from "./markdown.js";
import {
  createSlashCompleter,
  formatSlashHintLines,
  getSlashSuggestions,
  resolveSlashEnterAction,
  type SlashSuggestion,
} from "./slash-hints.js";

export interface TuiFrontendOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Optional explicit color toggle for Markdown rendering (defaults to TTY detection) */
  color?: boolean;
  /** Auto-collapse thinking into a compact summary once reasoning ends (default: true) */
  collapseThinking?: boolean;
}

const PROMPT_PLAIN = "acode> ";
/** Sentinel line resolving an `ask_question` prompt as dismissed (Ctrl+C / abort). */
const QUESTION_CANCEL_INPUT = "\u0003";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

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

function formatDurationSeconds(durationMs: number): string {
  const sec = Math.max(0.1, durationMs / 1000);
  return `${sec.toFixed(1)}s`;
}

/**
 * Lightweight native terminal TUI frontend (zero React/Ink, pi-tui inspired).
 * Features streaming rich Markdown rendering, auto-collapsing thinking blocks,
 * resize-safe slash command hints, mid-turn steering, and interactive tool approvals.
 */
export class TuiFrontendAdapter implements FrontendAdapter {
  readonly name = "tui";
  readonly description =
    "Lightweight native terminal TUI with rich Markdown streaming, steering, and approvals";

  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly mdRenderer: StreamingMarkdownRenderer;
  private readonly collapseThinking: boolean;

  private controller: AgentController | null = null;
  private isTTY = false;
  private rl: ReadlineInterface | null = null;
  private unsubscribe: (() => void) | null = null;
  private keypressListener: ((str: string, key?: Key) => void) | null = null;
  private resizeListener: (() => void) | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingApprovalResolver: ((answer: string) => void) | null = null;
  /** Line resolver while an `ask_question` prompt awaits the user's answer */
  private pendingQuestionResolver: ((answer: string) => void) | null = null;

  private inThinking = false;
  private thinkingBuffer = "";
  private thinkingStartedAt = 0;
  private thinkingPreviewLines = 0;
  private thinkingSpinnerIdx = 0;
  private lastThinkingRenderAt = 0;
  private lastThinkingText = "";
  private lastThinkingDurationMs = 0;

  private inAssistantText = false;
  private lastInterruptAt = 0;
  private renderedHintLines = 0;
  private activeHintKind: "slash" | "file" | null = null;
  private activeSuggestions: SlashSuggestion[] = [];
  private selectedHintIndex = 0;
  private hintSelectionMoved = false;
  private lastHintQuery = "";
  private inBracketedPaste = false;
  private suppressTtyIntercept = false;
  private consumedKeypress = false;
  private pendingSlashResolution: ReturnType<typeof resolveSlashEnterAction> | null = null;

  private lastBannerStateKey = "";
  private bannerRowCount = 0;
  private rowsBelowBanner = 0;
  private bannerScrollInvalidated = false;

  constructor(options: TuiFrontendOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.collapseThinking = options.collapseThinking ?? true;
    this.mdRenderer = new StreamingMarkdownRenderer({
      color: options.color,
      getWidth: () => this.getColumns(),
    });
  }

  private getLocale(): Locale {
    return this.controller?.getLocale() ?? "en";
  }

  private getColumns(): number {
    const outCols = (this.output as NodeJS.WriteStream).columns;
    return Math.max(20, outCols || process.stdout.columns || 80);
  }

  private getRows(): number {
    const outRows = (this.output as NodeJS.WriteStream).rows;
    return Math.max(8, outRows || process.stdout.rows || 24);
  }

  private countWrappedRows(text: string): number {
    const cols = this.getColumns();
    const plain = stripAnsi(text);
    const width = displayWidth(plain);
    return Math.max(1, Math.ceil(Math.max(1, width) / cols));
  }

  private writeRaw(text: string): void {
    this.output.write(text);
  }

  private write(text: string): void {
    this.output.write(text);
    if (this.bannerRowCount > 0 && !this.bannerScrollInvalidated && text.includes("\n")) {
      const newlines = text.split("\n").length - 1;
      this.rowsBelowBanner += newlines;
    }
  }

  private writeLine(text = ""): void {
    this.output.write(`${text}\n`);
    if (this.bannerRowCount > 0 && !this.bannerScrollInvalidated) {
      const segments = text.split("\n");
      for (const seg of segments) {
        this.rowsBelowBanner += this.countWrappedRows(seg);
      }
    }
  }

  private clearSlashHints(): void {
    if (this.renderedHintLines > 0) {
      if (this.rl) {
        const geom = computePromptGeometry(this.rl.line, this.rl.cursor, this.getColumns());
        const down = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}B` : "";
        const up = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}A` : "";
        // Clear strictly after the end of the prompt line(s) so mid-line cursors never erase user text
        this.writeRaw(`${down}\x1b[${geom.endCol}G\x1b[J${up}\x1b[${geom.cursorCol}G`);
      } else {
        this.writeRaw("\x1b[J");
      }
      this.renderedHintLines = 0;
    }
    this.activeHintKind = null;
    this.activeSuggestions = [];
    this.selectedHintIndex = 0;
    this.hintSelectionMoved = false;
    this.lastHintQuery = "";
  }

  private replaceReadlineLine(rl: ReadlineInterface, nextText: string): void {
    this.suppressTtyIntercept = true;
    try {
      this.clearSlashHints();
      rl.write(null, { ctrl: true, name: "e" });
      rl.write(null, { ctrl: true, name: "u" });
      rl.write(nextText);
    } finally {
      this.suppressTtyIntercept = false;
    }
  }

  private renderSlashHints(controller: AgentController, rl: ReadlineInterface): void {
    const line = rl.line;
    const locale = controller.getLocale();
    const cols = this.getColumns();
    const rows = this.getRows();
    const maxItems = Math.max(2, Math.min(11, rows - 5));

    let hintKind: "slash" | "file" | null = null;
    let result: ReturnType<typeof getSlashSuggestions> | null = null;

    if (line.startsWith("/")) {
      hintKind = "slash";
      result = getSlashSuggestions(
        line,
        controller.listCommands(),
        controller.listProviders(),
        maxItems,
        locale,
      );
    } else {
      const fileResult = getAtFileSuggestions(
        line,
        rl.cursor,
        controller.getWorkspaceRoot(),
        maxItems,
        locale,
      );
      if (fileResult) {
        hintKind = "file";
        result = fileResult.result;
      }
    }

    if (!hintKind || !result) {
      this.clearSlashHints();
      return;
    }

    const queryKey = hintKind === "slash" ? `slash:${line}` : `file:${line}:${rl.cursor}`;
    if (queryKey !== this.lastHintQuery) {
      this.lastHintQuery = queryKey;
      this.selectedHintIndex = 0;
      this.hintSelectionMoved = false;
    }

    this.activeHintKind = hintKind;
    this.activeSuggestions = result.items;
    if (result.items.length === 0) {
      this.selectedHintIndex = 0;
      this.hintSelectionMoved = false;
    } else if (this.selectedHintIndex >= result.items.length) {
      this.selectedHintIndex = result.items.length - 1;
    }

    // Clamp strictly to cols - 1 so no hint line ever soft-wraps onto a second physical row
    const hintLines = formatSlashHintLines(
      result,
      Math.max(16, cols - 1),
      this.selectedHintIndex,
      locale,
    );
    const geom = computePromptGeometry(line, rl.cursor, cols);

    const downSeq = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}B` : "";
    const upSeq = geom.rowsBelowCursor > 0 ? `\x1b[${geom.rowsBelowCursor}A` : "";
    const moveToPromptEnd = `${downSeq}\x1b[${geom.endCol}G`;

    if (hintLines.length === 0) {
      const restore = `${upSeq}\x1b[${geom.cursorCol}G`;
      this.writeRaw(`${moveToPromptEnd}\x1b[J${restore}`);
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
    this.writeRaw(frame);
    this.renderedHintLines = hintLines.length;
  }

  private formatPermissionBadge(mode: PermissionMode): string {
    switch (mode) {
      case "read-only":
        return ansi.blue(mode);
      case "auto-edit":
        return ansi.green(mode);
      case "full-auto":
        return ansi.yellow(mode);
      default:
        return ansi.cyan(mode);
    }
  }

  private cyclePermissionMode(controller: AgentController, rl: ReadlineInterface): void {
    const locale = controller.getLocale();
    const prev = controller.getPermissionMode();
    const next = nextPermissionMode(prev);
    controller.setPermissionMode(next);
    this.clearSlashHints();
    this.writeRaw("\r\x1b[K");
    this.writeLine(
      `${ansi.dim(pickText(locale, "[Permission mode]", "[权限模式]"))} ${ansi.dim(prev)} -> ${this.formatPermissionBadge(next)}`,
    );
    this.syncBannerIfChanged(controller);
    rl.prompt(true);
    this.renderSlashHints(controller, rl);
  }

  async start(controller: AgentController): Promise<void> {
    this.controller = controller;
    this.printBanner(controller);

    this.unsubscribe = controller.eventBus.subscribe((event) => {
      this.renderEvent(event);
    });

    controller.setApprovalHandler((req) => this.askApproval(req));
    controller.setUserQuestionHandler?.((req) => this.askQuestion(req));

    const isTTY = Boolean((this.input as NodeJS.ReadStream).isTTY);
    this.isTTY = isTTY;
    const rl = createInterface({
      input: this.input,
      output: this.output,
      terminal: isTTY,
      prompt: `${ansi.cyan("acode>")} `,
      completer: createSlashCompleter(controller),
    });
    this.rl = rl;

    if (isTTY) {
      // Enable bracketed paste mode so multi-line pastes don't prematurely submit
      this.writeRaw("\x1b[?2004h");
      emitKeypressEvents(this.input, rl);

      // Intercept Up/Down/Tab/Enter synchronously before readline touches history or stdout
      const rlInternal = rl as unknown as {
        _ttyWrite?: (s: string, key?: Key) => void;
      };
      const origTtyWrite = rlInternal._ttyWrite?.bind(rl);
      if (origTtyWrite) {
        rlInternal._ttyWrite = (s: string, key?: Key) => {
          // Bracketed paste start / end markers
          const keyCode = (key as { code?: string } | undefined)?.code;
          if (key?.sequence === "\x1b[200~" || keyCode === "[200~" || s === "\x1b[200~") {
            this.inBracketedPaste = true;
            this.consumedKeypress = true;
            return;
          }
          if (key?.sequence === "\x1b[201~" || keyCode === "[201~" || s === "\x1b[201~") {
            this.inBracketedPaste = false;
            this.consumedKeypress = true;
            return;
          }
          if (this.inBracketedPaste) {
            if (key?.name === "return" || key?.name === "enter" || s === "\r" || s === "\n") {
              this.consumedKeypress = true;
              origTtyWrite(" ", undefined);
              return;
            }
            if (s && (s.includes("\r") || s.includes("\n"))) {
              this.consumedKeypress = true;
              origTtyWrite(s.replace(/\r?\n/g, " "), undefined);
              return;
            }
            origTtyWrite(s, key);
            return;
          }

          if (
            !this.suppressTtyIntercept &&
            !this.hasPendingPrompt &&
            !controller.isRunning() &&
            key?.shift &&
            key.name === "tab"
          ) {
            this.consumedKeypress = true;
            this.cyclePermissionMode(controller, rl);
            return;
          }
          if (
            !this.suppressTtyIntercept &&
            !this.hasPendingPrompt &&
            !controller.isRunning() &&
            this.renderedHintLines > 0 &&
            this.activeSuggestions.length > 0
          ) {
            if (key?.name === "up") {
              this.consumedKeypress = true;
              this.selectedHintIndex =
                (this.selectedHintIndex - 1 + this.activeSuggestions.length) %
                this.activeSuggestions.length;
              this.hintSelectionMoved = true;
              this.renderSlashHints(controller, rl);
              return;
            }
            if (key?.name === "down") {
              this.consumedKeypress = true;
              this.selectedHintIndex = (this.selectedHintIndex + 1) % this.activeSuggestions.length;
              this.hintSelectionMoved = true;
              this.renderSlashHints(controller, rl);
              return;
            }
            if (key?.name === "tab" && !key.shift) {
              const picked =
                this.activeSuggestions[this.selectedHintIndex] ?? this.activeSuggestions[0];
              if (picked) {
                this.consumedKeypress = true;
                this.replaceReadlineLine(rl, picked.completion);
                this.renderSlashHints(controller, rl);
                return;
              }
            }
            if (key?.name === "return" || key?.name === "enter") {
              if (this.activeHintKind === "file") {
                const picked =
                  this.activeSuggestions[this.selectedHintIndex] ?? this.activeSuggestions[0];
                if (picked) {
                  this.consumedKeypress = true;
                  this.replaceReadlineLine(rl, picked.completion);
                  this.renderSlashHints(controller, rl);
                  return;
                }
              }
              const resolution = resolveSlashEnterAction(
                rl.line,
                controller.listCommands(),
                controller.listProviders(),
                {
                  selectedIndex: this.selectedHintIndex,
                  selectionMoved: this.hintSelectionMoved,
                  suggestions: this.activeSuggestions,
                  locale: controller.getLocale(),
                },
              );
              if (resolution.action === "complete") {
                this.consumedKeypress = true;
                this.replaceReadlineLine(rl, resolution.text);
                this.renderSlashHints(controller, rl);
                return;
              }
              this.pendingSlashResolution = resolution;
              this.clearSlashHints();
              origTtyWrite(s, key);
              return;
            }
          }
          origTtyWrite(s, key);
        };
      }

      const onKeypress = (_str: string, key?: Key) => {
        if (this.consumedKeypress) {
          this.consumedKeypress = false;
          return;
        }
        if (
          this.inBracketedPaste ||
          this.suppressTtyIntercept ||
          this.hasPendingPrompt ||
          controller.isRunning()
        ) {
          return;
        }
        if (key?.ctrl && key.name === "o") {
          this.clearSlashHints();
          this.writeRaw("\r\x1b[K");
          this.showLastThinking();
          rl.prompt(true);
          return;
        }
        if (key?.name === "return" || key?.name === "enter") {
          this.clearSlashHints();
          return;
        }
        if (key?.name === "escape") {
          this.clearSlashHints();
          return;
        }
        queueMicrotask(() => {
          if (this.rl && !this.hasPendingPrompt && !controller.isRunning()) {
            this.renderSlashHints(controller, this.rl);
          }
        });
      };
      this.keypressListener = onKeypress;
      this.input.on("keypress", onKeypress);

      // Re-clear & re-render hints or live thinking preview cleanly whenever the terminal resizes
      const onResize = () => {
        this.bannerScrollInvalidated = true;
        if (this.renderedHintLines > 0) {
          this.writeRaw("\x1b[J");
          this.renderedHintLines = 0;
        }
        if (this.resizeTimer) {
          clearTimeout(this.resizeTimer);
        }
        this.resizeTimer = setTimeout(() => {
          this.resizeTimer = null;
          if (this.inThinking && this.collapseThinking) {
            this.renderThinkingLive(true);
            return;
          }
          if (!this.rl || this.hasPendingPrompt || controller.isRunning()) return;
          this.renderSlashHints(controller, this.rl);
        }, 40);
      };
      this.resizeListener = onResize;
      this.output.on("resize", onResize);
    }

    await new Promise<void>((resolve) => {
      rl.on("SIGINT", () => {
        const locale = this.getLocale();
        this.clearSlashHints();
        if (this.pendingApprovalResolver) {
          const r = this.pendingApprovalResolver;
          this.pendingApprovalResolver = null;
          r("n");
          return;
        }
        if (this.pendingQuestionResolver) {
          const r = this.pendingQuestionResolver;
          this.pendingQuestionResolver = null;
          r(QUESTION_CANCEL_INPUT);
          return;
        }
        if (controller.isRunning()) {
          this.writeLine(
            `\n${ansi.yellow(pickText(locale, "[Aborting current turn...]", "[正在中止当前轮次...]"))}`,
          );
          controller.abort();
          return;
        }
        const now = Date.now();
        if (now - this.lastInterruptAt < 1500) {
          this.writeLine(`\n${ansi.dim(pickText(locale, "Goodbye.", "再见。"))}`);
          rl.close();
          return;
        }
        this.lastInterruptAt = now;
        this.writeLine(
          `\n${ansi.dim(
            pickText(
              locale,
              "Press Ctrl+C again to exit, or type /exit.",
              "再按一次 Ctrl+C 退出，或输入 /exit。",
            ),
          )}`,
        );
        rl.prompt();
      });

      rl.on("line", (rawLine) => {
        const locale = this.getLocale();
        const preResolved = this.pendingSlashResolution;
        this.pendingSlashResolution = null;
        this.clearSlashHints();

        if (this.bannerRowCount > 0 && !this.bannerScrollInvalidated) {
          const cols = this.getColumns();
          const promptWidth = this.hasPendingPrompt ? 0 : displayWidth(PROMPT_PLAIN);
          const totalWidth = promptWidth + displayWidth(rawLine);
          this.rowsBelowBanner += Math.max(1, Math.ceil(Math.max(1, totalWidth) / cols));
        }

        // Intercept answer while an ask_question prompt is pending
        if (this.pendingQuestionResolver) {
          const resolveQuestion = this.pendingQuestionResolver;
          this.pendingQuestionResolver = null;
          resolveQuestion(rawLine);
          return;
        }

        // Intercept answer when waiting for a tool permission decision
        if (this.pendingApprovalResolver) {
          const resolveApproval = this.pendingApprovalResolver;
          this.pendingApprovalResolver = null;
          resolveApproval(rawLine.trim().toLowerCase());
          return;
        }

        const rawTrimmed = rawLine.trim();
        if (!rawTrimmed) {
          if (!controller.isRunning()) rl.prompt();
          return;
        }

        // Mid-turn steering & follow-up controls while agent is actively running
        if (controller.isRunning()) {
          if (rawTrimmed === "/exit" || rawTrimmed === "/quit") {
            rl.close();
            return;
          }
          if (rawTrimmed.startsWith("!steer ")) {
            const msg = rawTrimmed.slice(7).trim();
            controller.steer(msg);
            this.writeLine(
              ansi.magenta(
                `${pickText(locale, "[steering queued]", "[已加入纠偏队列]")} ${truncateInline(msg, 80)}`,
              ),
            );
            return;
          }
          if (rawTrimmed.startsWith(">>")) {
            const msg = rawTrimmed.slice(2).trim();
            controller.followUp(msg);
            this.writeLine(
              ansi.blue(
                `${pickText(locale, "[follow-up queued]", "[已加入后续队列]")} ${truncateInline(msg, 80)}`,
              ),
            );
            return;
          }
          // Default behavior while busy: treat plain input as mid-turn steering (pi-style)
          controller.steer(rawTrimmed);
          this.writeLine(
            ansi.magenta(
              `${pickText(locale, "[steering queued]", "[已加入纠偏队列]")} ${truncateInline(rawTrimmed, 80)}`,
            ),
          );
          return;
        }

        // Resolve incomplete slash commands to the selected or top matched suggestion
        let line = rawTrimmed;
        if (rawTrimmed.startsWith("/")) {
          const resolution =
            preResolved ??
            resolveSlashEnterAction(
              rawTrimmed,
              controller.listCommands(),
              controller.listProviders(),
              { locale },
            );

          if (resolution.action === "list") {
            const result = getSlashSuggestions(
              "/",
              controller.listCommands(),
              controller.listProviders(),
              20,
              locale,
            );
            for (const h of formatSlashHintLines(
              result,
              Math.max(16, this.getColumns() - 1),
              0,
              locale,
            )) {
              this.writeLine(h);
            }
            rl.prompt();
            return;
          }

          if (resolution.action === "complete") {
            if (isTTY) {
              rl.prompt();
              this.replaceReadlineLine(rl, resolution.text);
              this.renderSlashHints(controller, rl);
            } else {
              this.writeLine(
                ansi.dim(
                  pickText(
                    locale,
                    `Incomplete command — expected arguments: ${resolution.text}`,
                    `命令不完整，需要参数：${resolution.text}`,
                  ),
                ),
              );
              rl.prompt();
            }
            return;
          }

          line = resolution.line;
          if (line !== rawTrimmed) {
            this.writeLine(ansi.dim(`→ ${line}`));
          }
        }

        if (line === "/exit" || line === "/quit") {
          rl.close();
          return;
        }

        if (line === "/thinking show" || line === "/think show" || line === "/t show") {
          this.showLastThinking();
          rl.prompt();
          return;
        }

        // Idle: slash command or new prompt
        void (async () => {
          try {
            if (line.startsWith("/")) {
              await controller.runCommand(line, (msg) => this.writeLine(msg));
              this.syncBannerIfChanged(controller);
            } else {
              await controller.prompt(line);
              this.syncBannerIfChanged(controller);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.writeLine(ansi.red(`${pickText(this.getLocale(), "Error:", "错误：")} ${msg}`));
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
    if (this.isTTY) {
      this.writeRaw("\x1b[?2004l");
      this.inBracketedPaste = false;
    }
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
    this.controller = null;
  }

  private computeBannerStateKey(controller: AgentController): string {
    const info = controller.getSessionInfo();
    const mcps = controller.listMcpServers();
    const mcpConnected = mcps.filter((m) => m.connected).length;
    return [
      controller.getLocale(),
      info.sessionId,
      info.model,
      controller.getThinkingLevel(),
      controller.getPermissionMode(),
      controller.listTools().length,
      mcpConnected,
      mcps.length,
    ].join("|");
  }

  private buildBannerStatusLine(controller: AgentController, maxWidth: number): string {
    const locale = controller.getLocale();
    const info = controller.getSessionInfo();
    const mcps = controller.listMcpServers();
    const mcpConnected = mcps.filter((m) => m.connected).length;
    const permBadge = this.formatPermissionBadge(controller.getPermissionMode());
    const raw =
      locale === "zh"
        ? `${ansi.dim("会话:")} ${info.sessionId}  ${ansi.dim("模型:")} ${info.model}  ${ansi.dim("思考:")} ${controller.getThinkingLevel()}  ${ansi.dim("权限:")} ${permBadge}  ${ansi.dim("工具:")} ${controller.listTools().length}  ${ansi.dim("MCP:")} ${mcpConnected}/${mcps.length}`
        : `${ansi.dim("Session:")} ${info.sessionId}  ${ansi.dim("Model:")} ${info.model}  ${ansi.dim("Thinking:")} ${controller.getThinkingLevel()}  ${ansi.dim("Mode:")} ${permBadge}  ${ansi.dim("Tools:")} ${controller.listTools().length}  ${ansi.dim("MCP:")} ${mcpConnected}/${mcps.length}`;
    return truncateDisplayWidth(raw, maxWidth);
  }

  private buildBannerLines(controller: AgentController): string[] {
    const locale = controller.getLocale();
    const maxWidth = Math.max(20, this.getColumns() - 1);
    const ruleWidth = Math.min(maxWidth, 96);
    const title = truncateDisplayWidth(
      `${ansi.bold(ansi.cyan("acode"))} ${ansi.dim(
        pickText(locale, "— A Lightweight Coding Agent", "— 轻量编码智能体"),
      )}`,
      maxWidth,
    );
    const status = this.buildBannerStatusLine(controller, maxWidth);
    const tips = ansi.dim(
      truncateDisplayWidth(
        pickText(
          locale,
          "Type /help for commands, /mode or Shift+Tab for permissions, /lang for language. While busy: type to steer, '>> msg' to follow-up, Ctrl+C to abort.",
          "输入 /help 查看命令，/mode 或 Shift+Tab 切换权限模式，/lang 切换语言。运行中：直接输入纠偏，'>> 消息' 追加后续任务，Ctrl+C 中止。",
        ),
        maxWidth,
      ),
    );
    return [horizontalRule(ruleWidth), title, status, tips, horizontalRule(ruleWidth)];
  }

  private printBanner(controller: AgentController): void {
    const lines = this.buildBannerLines(controller);
    this.bannerRowCount = 0;
    for (const line of lines) {
      this.writeLine(line);
    }
    this.lastBannerStateKey = this.computeBannerStateKey(controller);
    this.bannerRowCount = lines.length;
    this.rowsBelowBanner = 0;
    this.bannerScrollInvalidated = false;
  }

  private syncBannerIfChanged(controller: AgentController): void {
    const nextKey = this.computeBannerStateKey(controller);
    if (nextKey === this.lastBannerStateKey) return;
    this.lastBannerStateKey = nextKey;

    if (
      this.isTTY &&
      !this.bannerScrollInvalidated &&
      this.bannerRowCount > 0 &&
      this.rowsBelowBanner + this.bannerRowCount < this.getRows()
    ) {
      const lines = this.buildBannerLines(controller);
      const up = this.rowsBelowBanner + this.bannerRowCount;
      const body = lines.map((l) => `${l}\x1b[K`).join("\r\n");
      this.writeRaw(`\x1b[s\x1b[${up}A\r${body}\x1b[u`);
      return;
    }

    const maxWidth = Math.max(20, this.getColumns() - 1);
    this.writeLine(this.buildBannerStatusLine(controller, maxWidth));
  }

  /** True while any interactive prompt (approval or question) owns the input line. */
  private get hasPendingPrompt(): boolean {
    return Boolean(this.pendingApprovalResolver || this.pendingQuestionResolver);
  }

  private readQuestionLine(): Promise<string> {
    return new Promise<string>((resolve) => {
      this.pendingQuestionResolver = resolve;
    });
  }

  /**
   * Interactive `ask_question` prompt: numbered recommended options plus a free-form
   * answer. Returns null when the TUI has no terminal to prompt on (piped/headless),
   * so the tool degrades instead of hanging a turn.
   */
  private async askQuestion(req: UserQuestionRequest): Promise<UserQuestionResponse | null> {
    if (!this.isTTY || !this.rl) return null;
    const locale = this.getLocale();
    this.flushTextState();
    this.writeLine("");
    if (req.header) {
      this.writeLine(ansi.cyan(`? ${req.header}`));
    }
    this.writeLine(`${ansi.bold("?")} ${req.question}`);
    req.options.forEach((option, index) => {
      const desc = option.description ? ansi.dim(` — ${option.description}`) : "";
      this.writeLine(`  ${ansi.cyan(`${index + 1})`)} ${option.label}${desc}`);
    });

    const cancelFromAbort = () => {
      const resolver = this.pendingQuestionResolver;
      if (!resolver) return;
      this.pendingQuestionResolver = null;
      resolver(QUESTION_CANCEL_INPUT);
    };
    req.signal?.addEventListener("abort", cancelFromAbort, { once: true });

    try {
      while (!req.signal?.aborted) {
        const count = req.options.length;
        const freeformHint = req.allowFreeform
          ? pickText(locale, " or type your own answer", " 或直接输入自定义答案")
          : "";
        const hint =
          count > 0
            ? pickText(
                locale,
                `  Answer [1-${count}]${freeformHint} (Ctrl+C to skip): `,
                `  请回答 [1-${count}]${freeformHint}（Ctrl+C 跳过）：`,
              )
            : pickText(
                locale,
                `  ${req.placeholder ?? "Type your answer"} (Ctrl+C to skip): `,
                `  ${req.placeholder ?? "请输入回答"}（Ctrl+C 跳过）：`,
              );
        this.write(ansi.dim(hint));
        const line = await this.readQuestionLine();
        const trimmed = line.trim();
        if (trimmed === QUESTION_CANCEL_INPUT) {
          this.writeLine("");
          return { selected: [], cancelled: true };
        }
        if (!trimmed) {
          // Bare Enter: re-render the hint instead of treating it as an empty answer.
          continue;
        }
        if (count > 0 && /^\d+$/.test(trimmed)) {
          const index = Number.parseInt(trimmed, 10) - 1;
          const option = req.options[index];
          if (option) {
            return { selected: [option.value] };
          }
        }
        if (req.allowFreeform) {
          return { selected: [], text: trimmed };
        }
        this.writeLine(
          ansi.yellow(
            pickText(
              locale,
              `  Please pick a number between 1 and ${count}.`,
              `  请输入 1-${count} 之间的编号。`,
            ),
          ),
        );
      }
    } finally {
      req.signal?.removeEventListener("abort", cancelFromAbort);
      if (this.pendingQuestionResolver) {
        this.pendingQuestionResolver = null;
      }
    }
    return { selected: [], cancelled: true };
  }

  private async askApproval(req: ToolApprovalRequest): Promise<ToolApprovalDecision> {
    const locale = this.getLocale();
    this.flushTextState();
    this.writeLine("");
    this.writeLine(
      `${ansi.yellow(pickText(locale, "⚠ Tool Approval Required:", "⚠ 需要工具权限审批："))} ${ansi.bold(req.toolName)} ${ansi.dim(`[${req.category}]`)}`,
    );
    if (req.reason) {
      this.writeLine(ansi.yellow(`  ${pickText(locale, "Reason:", "原因：")} ${req.reason}`));
    }
    if (req.previewDiff) {
      this.writeLine(ansi.dim(`  ${pickText(locale, "Diff Preview:", "变更预览：")}`));
      for (const diffLine of req.previewDiff.split("\n")) {
        if (diffLine.startsWith("+++") || diffLine.startsWith("---")) {
          this.writeLine(`  ${ansi.dim(diffLine)}`);
        } else if (diffLine.startsWith("@@")) {
          this.writeLine(`  ${ansi.cyan(diffLine)}`);
        } else if (diffLine.startsWith("+")) {
          this.writeLine(`  ${ansi.green(diffLine)}`);
        } else if (diffLine.startsWith("-")) {
          this.writeLine(`  ${ansi.red(diffLine)}`);
        } else {
          this.writeLine(`  ${ansi.gray(diffLine)}`);
        }
      }
    } else {
      this.writeLine(
        ansi.dim(
          `  ${pickText(locale, "Args:", "参数：")} ${truncateInline(JSON.stringify(req.args), 160)}`,
        ),
      );
    }
    this.write(
      ansi.yellow(
        pickText(
          locale,
          "  Allow? [y]es / [s]ession / [n]o: ",
          "  是否允许？[y]允许一次 / [s]本会话允许 / [n]拒绝: ",
        ),
      ),
    );

    const answer = await new Promise<string>((resolve) => {
      this.pendingApprovalResolver = resolve;
    });

    if (answer === "s" || answer === "session" || answer === "a" || answer === "always") {
      return "allow_session";
    }
    if (answer === "y" || answer === "yes" || answer === "是" || answer === "") {
      return "allow";
    }
    return "deny";
  }

  private renderThinkingLive(force = false): void {
    if (!this.isTTY || !this.collapseThinking) return;
    const now = Date.now();
    if (!force && now - this.lastThinkingRenderAt < 75) return;
    this.lastThinkingRenderAt = now;

    const locale = this.getLocale();
    const maxWidth = Math.max(16, this.getColumns() - 1);
    const spinner = SPINNER_FRAMES[this.thinkingSpinnerIdx % SPINNER_FRAMES.length] ?? "⠋";
    this.thinkingSpinnerIdx++;

    const elapsed = formatDurationSeconds(now - this.thinkingStartedAt);
    const charCount = this.thinkingBuffer.length;
    const header = truncateDisplayWidth(
      pickText(
        locale,
        `${spinner} thinking… (${elapsed} · ${charCount.toLocaleString()} chars)`,
        `${spinner} 思考中…（${elapsed} · ${charCount.toLocaleString()} 字符）`,
      ),
      maxWidth,
    );

    const nonEmptyLines = this.thinkingBuffer
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const tailLine = nonEmptyLines[nonEmptyLines.length - 1];

    const previewRows: string[] = [ansi.dim(ansi.italic(header))];
    if (tailLine && maxWidth > 20) {
      previewRows.push(`  ${ansi.gray(truncateDisplayWidth(tailLine, maxWidth - 2))}`);
    }

    const up = this.thinkingPreviewLines > 1 ? `\x1b[${this.thinkingPreviewLines - 1}A` : "";
    this.writeRaw(`${up}\r\x1b[J${previewRows.join("\r\n")}`);
    this.thinkingPreviewLines = previewRows.length;
  }

  private finishThinking(): void {
    if (!this.inThinking) return;
    this.inThinking = false;

    const locale = this.getLocale();
    const fullText = this.thinkingBuffer.trim();
    const durationMs = Math.max(100, Date.now() - this.thinkingStartedAt);
    this.thinkingBuffer = "";

    if (fullText) {
      this.lastThinkingText = fullText;
      this.lastThinkingDurationMs = durationMs;
    }

    if (!this.collapseThinking) {
      this.writeLine("");
      return;
    }

    if (this.isTTY && this.thinkingPreviewLines > 0) {
      const up = this.thinkingPreviewLines > 1 ? `\x1b[${this.thinkingPreviewLines - 1}A` : "";
      this.writeRaw(`${up}\r\x1b[J`);
      this.thinkingPreviewLines = 0;
    }

    if (!fullText) return;

    const lineCount = fullText.split("\n").length;
    const elapsed = formatDurationSeconds(durationMs);
    const hint = this.isTTY ? pickText(locale, "  [Ctrl+O to expand]", "  [Ctrl+O 展开]") : "";
    const summaryPlain =
      locale === "zh"
        ? `▸ 已思考 ${elapsed}（${fullText.length.toLocaleString()} 字符 · ${lineCount} 行）${hint}`
        : `▸ Thought for ${elapsed} (${fullText.length.toLocaleString()} chars · ${lineCount} ${lineCount === 1 ? "line" : "lines"})${hint}`;
    const summaryLine = this.isTTY
      ? truncateDisplayWidth(summaryPlain, Math.max(20, this.getColumns() - 1))
      : summaryPlain;
    this.writeLine(ansi.dim(ansi.italic(summaryLine)));
  }

  private showLastThinking(): void {
    const locale = this.getLocale();
    if (!this.lastThinkingText) {
      this.writeLine(
        ansi.dim(
          pickText(locale, "No recent thinking block to display.", "暂无可展开的思考过程。"),
        ),
      );
      return;
    }

    const width = Math.max(24, Math.min(this.getColumns(), 96));
    const elapsed = formatDurationSeconds(this.lastThinkingDurationMs);
    const label = pickText(
      locale,
      ` Thought (${elapsed} · ${this.lastThinkingText.length.toLocaleString()} chars) `,
      ` 思考过程（${elapsed} · ${this.lastThinkingText.length.toLocaleString()} 字符） `,
    );
    const fillLen = Math.max(4, width - 3 - displayWidth(label));

    this.writeLine("");
    this.writeLine(
      `${ansi.gray("╭─")}${ansi.dim(ansi.italic(label))}${ansi.gray("─".repeat(fillLen))}`,
    );
    for (const row of this.lastThinkingText.split("\n")) {
      this.writeLine(`${ansi.gray("│")} ${ansi.dim(ansi.italic(row))}`);
    }
    this.writeLine(ansi.gray(`╰${"─".repeat(Math.max(8, width - 1))}`));
  }

  private flushTextState(): void {
    if (this.inThinking) {
      this.finishThinking();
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
    const locale = this.getLocale();
    switch (event.type) {
      case "turn_start":
        this.mdRenderer.reset();
        this.writeLine("");
        break;

      case "thinking_delta":
        if (!this.inThinking) {
          this.flushTextState();
          this.inThinking = true;
          this.thinkingBuffer = "";
          this.thinkingStartedAt = Date.now();
          this.thinkingPreviewLines = 0;
          this.lastThinkingRenderAt = 0;
          if (!this.collapseThinking) {
            this.writeLine(ansi.dim(ansi.italic(pickText(locale, "┄ thinking", "┄ 思考中"))));
            this.write(ansi.dim(ansi.italic("  ")));
          }
        }
        this.thinkingBuffer += event.delta;
        if (this.collapseThinking) {
          this.renderThinkingLive(this.thinkingPreviewLines === 0);
        } else {
          this.write(ansi.dim(ansi.italic(event.delta.replace(/\n/g, "\n  "))));
        }
        break;

      case "message_delta": {
        if (this.inThinking) {
          this.finishThinking();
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
        const truncBadge = event.result.truncated
          ? ansi.yellow(pickText(locale, " [truncated]", " [已截断]"))
          : "";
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
            locale === "zh"
              ? `↳ 已注入中途纠偏${event.skippedToolCalls > 0 ? `（跳过 ${event.skippedToolCalls} 个待执行工具调用）` : ""}`
              : `↳ Steering injected${event.skippedToolCalls > 0 ? ` (skipped ${event.skippedToolCalls} pending tool calls)` : ""}`,
          ),
        );
        break;

      case "runtime_notification":
        this.flushTextState();
        this.writeLine(
          ansi.dim(
            locale === "zh"
              ? `↳ 后台任务状态更新（${event.count} 项）`
              : `↳ Background task update (${event.count})`,
          ),
        );
        break;

      case "compaction_start": {
        this.flushTextState();
        const reasonLabel =
          locale === "zh" ? (event.reason === "auto" ? "自动" : "手动") : event.reason;
        this.writeLine(
          ansi.yellow(
            pickText(
              locale,
              `⟳ Compacting session context (${reasonLabel})...`,
              `⟳ 正在压缩会话上下文（${reasonLabel}）...`,
            ),
          ),
        );
        break;
      }

      case "compaction_end": {
        const memInfo =
          event.consolidatedMemoryCount && event.consolidatedMemoryCount > 0
            ? pickText(
                locale,
                `, +${event.consolidatedMemoryCount} memories consolidated`,
                `，沉淀 ${event.consolidatedMemoryCount} 条长期记忆`,
              )
            : "";
        this.writeLine(
          ansi.yellow(
            pickText(
              locale,
              `✓ Compacted ${event.compactedEntryCount} entries (summary: ${event.summaryLength} chars${memInfo})`,
              `✓ 已压缩 ${event.compactedEntryCount} 条记录（摘要 ${event.summaryLength} 字符${memInfo}）`,
            ),
          ),
        );
        break;
      }

      case "subagent_start":
        this.flushTextState();
        this.writeLine(
          `${ansi.blue(pickText(locale, "↳ Sub-agent started:", "↳ 子智能体已启动："))} ${ansi.bold(event.role)} ${ansi.dim(`(${event.subSessionId}, depth=${event.depth}, ${event.provider}/${event.model})`)} — ${ansi.gray(truncateInline(event.task, 90))}`,
        );
        break;

      case "subagent_end": {
        const icon =
          event.stopReason === "error" || event.stopReason === "aborted"
            ? ansi.red("✗")
            : ansi.green("✓");
        const tokenInfo = event.usage ? `, tokens=${event.usage.totalTokens}` : "";
        this.writeLine(
          `  ${icon} ${ansi.blue(pickText(locale, "Sub-agent finished:", "子智能体已完成："))} ${event.role} ${ansi.dim(`(${event.subSessionId}, ${event.stopReason}, ${event.durationMs}ms${tokenInfo})`)}`,
        );
        break;
      }

      case "turn_end":
        if (event.usage) {
          const cacheInfo = event.usage.cacheReadTokens
            ? pickText(
                locale,
                `, cache_read=${event.usage.cacheReadTokens}`,
                `, 缓存读取=${event.usage.cacheReadTokens}`,
              )
            : "";
          this.writeLine(
            ansi.gray(
              locale === "zh"
                ? `[第 #${event.turnIndex} 轮 ${event.stopReason} | tokens: 输入=${event.usage.inputTokens}, 输出=${event.usage.outputTokens}${cacheInfo}]`
                : `[turn #${event.turnIndex} ${event.stopReason} | tokens: in=${event.usage.inputTokens}, out=${event.usage.outputTokens}${cacheInfo}]`,
            ),
          );
        }
        break;

      case "todo_updated": {
        this.flushTextState();
        const total = event.items.length;
        const done = event.items.filter((i) => i.status === "completed").length;
        if (total === 0) {
          this.writeLine(ansi.dim(pickText(locale, "☑ Todo list cleared.", "☑ 任务清单已清空。")));
        } else {
          this.writeLine(
            ansi.cyan(
              pickText(
                locale,
                `☑ Tasks (${done}/${total} completed):`,
                `☑ 任务进度（${done}/${total} 已完成）：`,
              ),
            ),
          );
          for (const item of event.items) {
            const icon =
              item.status === "completed"
                ? ansi.green("[x]")
                : item.status === "in_progress"
                  ? ansi.yellow("[~]")
                  : ansi.dim("[ ]");
            const text =
              item.status === "completed"
                ? ansi.dim(item.content)
                : item.status === "in_progress"
                  ? ansi.bold(item.content)
                  : item.content;
            this.writeLine(`  ${icon} ${text}`);
          }
        }
        break;
      }

      case "info":
        this.flushTextState();
        this.writeLine(ansi.blue(`ℹ ${event.message}`));
        break;

      case "progress_checkpoint": {
        this.flushTextState();
        const reasonText =
          event.reason === "max-inner-steps"
            ? pickText(locale, "step limit reached", "已达单轮步数上限")
            : event.reason === "max-tool-calls"
              ? pickText(locale, "tool-call limit reached", "已达单轮工具调用上限")
              : pickText(locale, "tool-error circuit breaker", "工具错误熔断");
        this.writeLine(
          ansi.yellow(
            pickText(
              locale,
              `↻ Turn interrupted (${reasonText}); progress checkpoint saved — ${event.completedCount} done, ${event.pendingCount} pending.`,
              `↻ 本轮被中断（${reasonText}），已保存进度检查点 —— 已完成 ${event.completedCount}，未执行 ${event.pendingCount}。`,
            ),
          ),
        );
        break;
      }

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
