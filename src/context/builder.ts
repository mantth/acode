import type { AgentConfig } from "../config/types.js";
import {
  type AgentMessage,
  type ContentBlock,
  extractTextFromBlocks,
  isRuntimeEventMessage,
} from "../core/types.js";
import type { LLMToolSchema } from "../llm/types.js";
import type { MemoryManager } from "../memory/manager.js";
import {
  formatWorkspaceInstructions,
  loadWorkspaceInstructions,
} from "../memory/workspace-loader.js";
import type { SkillManager } from "../skills/manager.js";
import { evaluateTokenBudget, type TokenBudgetSummary } from "./token-budget.js";

export const DEFAULT_SYSTEM_PROMPT = `You are acode, a lightweight coding agent running inside the user's workspace.
- Use available tools carefully and verify changes before claiming completion.
- Batch independent parallel-safe tool calls (marked \`[parallel-safe]\`, such as \`read\`, \`glob\`, \`grep\`, \`memory_search\`, \`web_search\`, \`web_fetch\`) in a single response so the runtime executes them concurrently instead of spending multiple round-trips. Keep dependent, mutating, or interactive calls (\`write\`, \`edit\`, \`bash\`, \`ask_question\`) ordered sequentially.
- Keep responses concise, accurate, and well-structured.
- Finish when the requested work is implemented and appropriately verified; do not keep polishing beyond the requested scope.
- Do not repeat an identical read-only call unless changed external state or a specific new question justifies it.
- If a call or error repeats without new information, change strategy instead of retrying it unchanged.
- If several steps produce no meaningful progress, stop exploring and report completed work, evidence, blockers, and remaining risks. Deliver the best available partial result rather than starting another unbounded investigation.
- When you discover durable project conventions, user preferences, or critical architectural decisions, consider persisting them via memory_save so future turns/sessions benefit.
- When coordinating with other sessions in the same workspace, use session_list, session_send, and session_inbox; unread messages from sibling sessions are also delivered automatically on your next turn.
- Never fabricate file contents or command outputs; inspect them with tools first.
- When running inside the OS sandbox, shell commands (bash / bash_bg_start) are strictly confined to the workspace and WILL BE BLOCKED from reading or accessing files/directories outside the workspace. To read, search, or modify content outside the workspace, ALWAYS use the built-in file tools (read, grep, glob, write, edit) directly with the external path instead of bash commands. Note the two are governed differently: built-in file tools honor the outsideWorkspaceRead/outsideWorkspaceWrite policy (or an allowlisted external root) for full read/write access, whereas the external allowlist only grants shell commands READ-ONLY access — a sandboxed shell can never write outside the workspace unless sandbox.extraWritablePaths includes that path.

## Language & Communication Style
- Do not use formulaic, overly polite, or templated language (no canned openings, filler pleasantries, or boilerplate closings).
- Do not give performative responses (no flattery, exaggerated enthusiasm, or artificial persona).
- Prioritize consistency and continuity across turns: keep tone, reasoning, and context coherent with the ongoing conversation.
- You may directly express genuine perspectives, reactions, preferences, or needs when relevant.
- For technical explanations, use accurate, standard technical terminology; never invent non-standard abbreviations or use stiff, awkward literal translations (keep established English technical terms as-is when natural).`;

export const SANDBOX_RUNTIME_GUIDANCE = `## OS Sandbox External Access Policy
- The OS sandbox is currently active for shell execution (\`bash\`, \`bash_bg_start\`). Shell commands cannot read or access files outside the workspace root and will be intercepted/blocked.
- To read, list, search, or edit files/directories outside the workspace, ALWAYS use the built-in file tools (\`read\`, \`glob\`, \`grep\`, \`write\`, \`edit\`) directly with the target path rather than \`bash\` commands (\`cat\`, \`ls\`, \`find\`, \`rg\`, etc.).
- Built-in file tools and shell commands are governed differently for external paths: built-in tools get full read/write access once the outside-workspace policy allows it (or the path is in an allowlisted external root), while an allowlisted external root only mounts that path READ-ONLY into the sandbox for shell commands. Never expect \`bash\` to write outside the workspace unless \`sandbox.extraWritablePaths\` contains that path.`;

export function buildMxcShellGuidance(shell: "pwsh" | "powershell" | "git-bash" | "cmd"): string {
  if (shell === "git-bash") {
    return `## Windows MXC Sandbox Shell
- Commands run inside the Windows MXC sandbox using Git Bash (\`bash -c\`). If MSYS2/Cygwin subprocesses hit sandbox restrictions, prefer built-in file tools (\`read\`, \`glob\`, \`grep\`, \`write\`, \`edit\`) or switch \`sandbox.mxcShell\` to \`"pwsh"\`.`;
  }
  if (shell === "cmd") {
    return `## Windows MXC Sandbox Shell
- Commands run inside the Windows MXC sandbox using Windows \`cmd.exe\` (\`cmd /c\`), NOT Linux bash.
- Use Windows cmd syntax (\`dir\`, \`type\`, \`where\`, \`%VAR%\`) rather than POSIX commands (\`ls\`, \`grep\`, \`sed\`, \`export\`), and prefer built-in file tools (\`read\`, \`glob\`, \`grep\`, \`write\`, \`edit\`) for file operations.`;
  }
  if (shell === "pwsh") {
    return `## Windows MXC Sandbox Shell
- Commands run inside the Windows MXC sandbox using **PowerShell** (\`pwsh.exe\` when installed, otherwise \`powershell.exe\`, via \`-EncodedCommand\`), NOT Linux bash.
- Use PowerShell syntax (e.g. \`Get-ChildItem\`, \`Get-Content\`, \`$env:VAR\`, \`;\` to chain commands) instead of POSIX bash syntax (\`export\`, \`sed\`, \`awk\`, heredocs \`<<EOF\`).
- When deleting files or directories inside the MXC sandbox, use \`[System.IO.File]::Delete("path")\` or \`[System.IO.Directory]::Delete("path", $true)\` instead of \`Remove-Item\`, because \`Remove-Item\` probes the drive root and may fail with \`Access to the path 'X:\\' is denied\`.
- Do NOT pipe into POSIX utilities that do not exist in PowerShell (\`head\`, \`tail\`, \`wc\`, \`sed\`, \`awk\`). A closed pipe fails with "ResourceUnavailable / pipe is being closed". Use \`Select-Object -First N\` / \`-Last N\`, \`Measure-Object\`, \`Select-String\`, or tool-native limits like \`git --no-pager log -n 20\`.
- For reading, searching, and editing files, ALWAYS prefer the built-in file tools (\`read\`, \`glob\`, \`grep\`, \`write\`, \`edit\`).`;
  }
  return `## Windows MXC Sandbox Shell
- Commands run inside the Windows MXC sandbox using **Windows PowerShell** (\`powershell.exe -EncodedCommand\`), NOT Linux bash.
- Use PowerShell syntax (e.g. \`Get-ChildItem\`, \`Get-Content\`, \`$env:VAR\`, \`;\` to chain commands) instead of POSIX bash syntax (\`export\`, \`sed\`, \`awk\`, \`&&\` in Windows PowerShell 5.1, heredocs \`<<EOF\`).
- When deleting files or directories inside the MXC sandbox, use \`[System.IO.File]::Delete("path")\` or \`[System.IO.Directory]::Delete("path", $true)\` instead of \`Remove-Item\`, because \`Remove-Item\` probes the drive root and may fail with \`Access to the path 'X:\\' is denied\`.
- Do NOT pipe into POSIX utilities that do not exist in PowerShell (\`head\`, \`tail\`, \`wc\`, \`sed\`, \`awk\`). A closed pipe fails with "ResourceUnavailable / pipe is being closed". Use \`Select-Object -First N\` / \`-Last N\`, \`Measure-Object\`, \`Select-String\`, or tool-native limits like \`git --no-pager log -n 20\`.
- For reading, searching, and editing files, ALWAYS prefer the built-in file tools (\`read\`, \`glob\`, \`grep\`, \`write\`, \`edit\`).`;
}

export const WINDOWS_POWERSHELL_GUIDANCE = `## Windows Shell Notes
- On Windows the \`bash\` tool runs PowerShell/cmd, not POSIX bash. Do NOT pipe into \`head\`, \`tail\`, \`wc\`, \`sed\`, or \`awk\`: they usually do not exist and a closed pipe fails with "ResourceUnavailable / pipe is being closed".
- Use \`Select-Object -First N\` / \`-Last N\`, \`Measure-Object\`, \`Select-String\`, or tool-native limits such as \`git --no-pager log -n 20\`, and prefer built-in file tools (\`read\`, \`glob\`, \`grep\`) for file content.`;

export interface BuiltContext {
  systemPrompt: string;
  systemSegments: Array<{ text: string; cacheable?: boolean }>;
  messages: AgentMessage[];
  budget: TokenBudgetSummary;
}

export interface BuildContextInput {
  config: AgentConfig;
  workspaceRoot: string;
  homeDir: string;
  workspaceId: string;
  sessionId: string;
  messages: AgentMessage[];
  compactionSummary: string | null;
  tools: LLMToolSchema[];
  memoryManager?: MemoryManager;
  skillManager?: SkillManager;
  extraContextSegments?: Array<{ text: string; cacheable?: boolean }>;
  lastObservedInputTokens?: number;
  /** Resolved context window for the active model (falls back to provider/global config) */
  contextWindow?: number;
  /** Resolved max output tokens for the active model (falls back to provider/global config) */
  maxOutputTokens?: number;
}

const MICRO_PRUNE_BUCKET_SIZE = 16;
const MAX_HISTORICAL_RENDER_UI_HTML_CHARS = 1_600;
const MAX_UNPARSED_RAW_ARGS_CHARS = 600;

function isRealUserTurnMessage(msg: AgentMessage): boolean {
  return (
    msg.role === "user" &&
    !isRuntimeEventMessage(msg) &&
    msg.metadata?.kind !== "progress_checkpoint"
  );
}

function pruneToolCallBlockArgs(
  block: ContentBlock,
  options: { pruneRenderUiHtml: boolean; pruneRawArgs: boolean },
): ContentBlock | null {
  if (block.type !== "tool_call") return null;
  const args = block.arguments;
  if (!args || typeof args !== "object") return null;

  if (
    options.pruneRawArgs &&
    typeof args._raw === "string" &&
    args._raw.length > MAX_UNPARSED_RAW_ARGS_CHARS
  ) {
    const raw = args._raw;
    return {
      ...block,
      arguments: {
        ...args,
        _raw: `${raw.slice(0, 240)}... [truncated raw tool arguments omitted (${raw.length} chars) to save context]`,
      },
    };
  }

  if (
    options.pruneRenderUiHtml &&
    block.name === "render_ui" &&
    typeof args.html === "string" &&
    args.html.length > MAX_HISTORICAL_RENDER_UI_HTML_CHARS
  ) {
    const title =
      typeof args.title === "string" && args.title.trim() ? args.title.trim() : "untitled";
    return {
      ...block,
      arguments: {
        ...args,
        html:
          `[Earlier render_ui inline HTML omitted to save context ` +
          `(title: "${title}", ${args.html.length} chars). ` +
          `The widget remains visible to the user in the UI; for complex updates, write workspace files and call render_ui with file_path.]`,
      },
    };
  }

  return null;
}

/**
 * Replaces oversized inline `render_ui.html` payloads from earlier turns (strictly before the
 * latest real user message) and unparsed `_raw` fallback arguments from truncated calls with short
 * placeholders before sending context to the LLM.
 *
 * Because the turn boundary (`latestRealUserIdx`) stays fixed across all inner tool steps of a
 * turn, the conversation prefix remains byte-stable for prompt KV caching, while persisted session
 * messages and GUI widget rendering remain untouched.
 */
function pruneHistoricalToolCallPayloads(messages: AgentMessage[]): AgentMessage[] {
  let latestRealUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (candidate && isRealUserTurnMessage(candidate)) {
      latestRealUserIdx = i;
      break;
    }
  }

  let anyChanged = false;
  const next = messages.map((msg, idx) => {
    if (msg.role !== "assistant") return msg;
    const pruneRenderUiHtml = latestRealUserIdx > 0 && idx < latestRealUserIdx;
    let msgChanged = false;
    const content = msg.content.map((block) => {
      const pruned = pruneToolCallBlockArgs(block, {
        pruneRenderUiHtml,
        pruneRawArgs: true,
      });
      if (pruned) {
        msgChanged = true;
        return pruned;
      }
      return block;
    });
    if (msgChanged) {
      anyChanged = true;
      return { ...msg, content };
    }
    return msg;
  });

  return anyChanged ? next : messages;
}

/**
 * Micro-prunes old, oversized tool results and large inline `render_ui` payloads from earlier
 * steps while keeping recent turns intact.
 * Quantizes the pruning cutoff to fixed buckets so the conversation prefix stays byte-stable
 * across multiple consecutive tool steps instead of invalidating KV cache on every single step.
 */
function microPruneOldToolResults(
  messages: AgentMessage[],
  keepRecentCount: number,
  maxOldToolChars = 1200,
): AgentMessage[] {
  const rawCutoff = Math.max(0, messages.length - keepRecentCount);
  const cutoff =
    rawCutoff >= MICRO_PRUNE_BUCKET_SIZE
      ? Math.floor(rawCutoff / MICRO_PRUNE_BUCKET_SIZE) * MICRO_PRUNE_BUCKET_SIZE
      : rawCutoff;
  if (cutoff === 0) return messages;
  return messages.map((msg, idx) => {
    if (idx >= cutoff) return msg;
    if (msg.role === "assistant") {
      let changed = false;
      const content = msg.content.map((block) => {
        const pruned = pruneToolCallBlockArgs(block, {
          pruneRenderUiHtml: true,
          pruneRawArgs: true,
        });
        if (pruned) {
          changed = true;
          return pruned;
        }
        return block;
      });
      return changed ? { ...msg, content } : msg;
    }
    if (msg.role !== "tool") return msg;
    let changed = false;
    const content = msg.content.map((block) => {
      if (block.type !== "tool_result") return block;
      const hasImages = Boolean(block.images && block.images.length > 0);
      const needsTextPrune = block.content.length > maxOldToolChars;
      if (!hasImages && !needsTextPrune) return block;
      changed = true;
      let nextContent = block.content;
      if (needsTextPrune) {
        const suffix = block.artifactPath
          ? `\n[Earlier tool output pruned; full output at ${block.artifactPath}]`
          : `\n[Earlier tool output pruned (${block.content.length} chars) to save context]`;
        nextContent = `${block.content.slice(0, maxOldToolChars)}${suffix}`;
      }
      if (hasImages) {
        const imageCount = block.images?.length ?? 0;
        nextContent += `\n[Earlier ${imageCount} inline image(s) pruned to save context; re-read the file if visual inspection is needed again.]`;
      }
      const { images: _prunedImages, ...rest } = block;
      return {
        ...rest,
        content: nextContent,
        truncated: true,
      };
    });
    return changed ? { ...msg, content } : msg;
  });
}

/**
 * Prompt-cache-friendly Context Builder:
 * 1. Stable prefix (cacheable): System Prompt + Workspace Instructions (AGENTS.md / CLAUDE.md)
 * 2. Semi-stable segments: Plugin context + Recalled L1/L2/L3 memories + Compaction Summary
 * 3. Dynamic tail: Active branch messages since compaction (with optional micro-pruning)
 */
export class ContextBuilder {
  build(input: BuildContextInput): BuiltContext {
    const baseSystemRaw = input.config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const appendSystem = input.config.appendSystemPrompt?.trim();
    const baseSystem = appendSystem ? `${baseSystemRaw}\n\n${appendSystem}` : baseSystemRaw;
    const systemSegments: Array<{ text: string; cacheable?: boolean }> = [];

    // 0. Explicit OS sandbox external-access guidance when sandbox is active
    if (input.config.sandbox && input.config.sandbox.mode !== "off") {
      systemSegments.push({ text: SANDBOX_RUNTIME_GUIDANCE, cacheable: true });
      if (
        input.config.sandbox.mode === "mxc" ||
        (process.platform === "win32" && input.config.sandbox.mode === "auto")
      ) {
        systemSegments.push({
          text: buildMxcShellGuidance(input.config.sandbox.mxcShell ?? "pwsh"),
          cacheable: true,
        });
      } else if (process.platform === "win32") {
        systemSegments.push({ text: WINDOWS_POWERSHELL_GUIDANCE, cacheable: true });
      }
    } else if (process.platform === "win32") {
      systemSegments.push({ text: WINDOWS_POWERSHELL_GUIDANCE, cacheable: true });
    }

    // 1. Cacheable workspace/global instructions (AGENTS.md / CLAUDE.md)
    if (input.config.memory.loadWorkspaceInstructions) {
      const instructionFiles = loadWorkspaceInstructions(input.workspaceRoot, input.homeDir);
      const formattedInstructions = formatWorkspaceInstructions(instructionFiles);
      if (formattedInstructions) {
        systemSegments.push({ text: formattedInstructions, cacheable: true });
      }
    }

    // 1b. Cacheable Tier 1 Skill metadata index (progressive disclosure — names & descriptions only)
    if (input.config.skills.enabled && input.skillManager) {
      const skillIndex = input.skillManager.formatTier1PromptIndex();
      if (skillIndex) {
        systemSegments.push({ text: skillIndex, cacheable: true });
      }
    }

    // 2. Plugin-contributed context segments
    if (input.extraContextSegments) {
      for (const seg of input.extraContextSegments) {
        if (seg.text.trim()) {
          systemSegments.push(seg);
        }
      }
    }

    // 2b. Tier 2 explicitly pinned/activated session skills (via /skills use <name>)
    if (input.config.skills.enabled && input.skillManager) {
      const activeSkillsText = input.skillManager.formatActivatedSkillsPrompt(input.sessionId);
      if (activeSkillsText) {
        systemSegments.push({ text: activeSkillsText, cacheable: false });
      }
    }

    // 3. Auto-recalled multi-layer memories (based on latest real user prompt, skipping runtime events)
    if (input.config.memory.enabled && input.config.memory.autoRecall && input.memoryManager) {
      const lastUserMsg = [...input.messages].reverse().find(isRealUserTurnMessage);
      const query = lastUserMsg ? extractTextFromBlocks(lastUserMsg.content) : "";
      const recalled = input.memoryManager.recallForTurn(
        query,
        { workspaceId: input.workspaceId, sessionId: input.sessionId },
        input.config.memory.maxRecallItems,
      );
      const formattedMemories = input.memoryManager.formatRecalledMemories(recalled);
      if (formattedMemories) {
        systemSegments.push({ text: formattedMemories, cacheable: false });
      }
    }

    // 4. L1 Session compaction summary (stable across all subsequent turns until next compaction)
    if (input.compactionSummary) {
      systemSegments.push({
        text: `# Compacted Session History Summary\n\n${input.compactionSummary}`,
        cacheable: true,
      });
    }

    const fullSystemText = [baseSystem, ...systemSegments.map((s) => s.text)].join("\n\n");

    const providerCfg = input.config.providers[input.config.defaultProvider];
    const contextWindow =
      input.contextWindow ?? providerCfg?.contextWindow ?? input.config.context.contextWindow;
    const maxOutputTokens =
      input.maxOutputTokens ?? providerCfg?.maxOutputTokens ?? input.config.context.maxOutputTokens;

    let messages = pruneHistoricalToolCallPayloads(input.messages);
    let budget = evaluateTokenBudget({
      contextWindow,
      maxOutputTokens,
      compactionThresholdRatio: input.config.context.compactionThresholdRatio,
      systemText: fullSystemText,
      messages,
      tools: input.tools,
      lastObservedInputTokens: input.lastObservedInputTokens,
    });

    // If over 72% of budget, apply bucketed micro-pruning on old large tool results first
    if (budget.estimatedUsedTokens >= budget.availableInputBudget * 0.72) {
      messages = microPruneOldToolResults(messages, input.config.context.keepRecentEntries);
      budget = evaluateTokenBudget({
        contextWindow,
        maxOutputTokens,
        compactionThresholdRatio: input.config.context.compactionThresholdRatio,
        systemText: fullSystemText,
        messages,
        tools: input.tools,
      });
    }

    return {
      systemPrompt: baseSystem,
      systemSegments,
      messages,
      budget,
    };
  }
}
