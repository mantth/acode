import type { AgentConfig } from "../config/types.js";
import type { PluginHost } from "../plugins/host.js";
import type { ToolApprovalDecision, ToolApprovalRequest, ToolCategory } from "./types.js";

export interface ToolAuthorizationResult {
  allowed: boolean;
  reason?: string;
  modifiedArgs?: Record<string, unknown>;
}

export type ToolApprovalHandler = (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>;

/**
 * Unified 4-stage tool authorization pipeline shared by SessionRuntime and SubAgentManager:
 * 1. Plugin `beforeToolCall` hooks (can allow, deny, or rewrite args)
 * 2. Configured category permission policy (`allow` / `ask` / `deny`)
 * 3. Session-scoped cached approvals (`allow_session`)
 * 4. Active frontend interactive approval handler (TUI / GUI / Web)
 */
export class ToolAuthorizer {
  private readonly sessionApprovedCategories = new Set<ToolCategory>();
  private readonly sessionApprovedTools = new Set<string>();
  private approvalHandler: ToolApprovalHandler | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly pluginHost: PluginHost,
  ) {}

  setApprovalHandler(handler: ToolApprovalHandler | null): void {
    this.approvalHandler = handler;
  }

  resetSessionApprovals(): void {
    this.sessionApprovedCategories.clear();
    this.sessionApprovedTools.clear();
  }

  approveToolForSession(toolName: string): void {
    this.sessionApprovedTools.add(toolName);
  }

  approveCategoryForSession(category: ToolCategory): void {
    this.sessionApprovedCategories.add(category);
  }

  async authorize(req: ToolApprovalRequest): Promise<ToolAuthorizationResult> {
    // 1. Run plugin hooks first
    const hookRes = await this.pluginHost.runBeforeToolCall(req);
    const effectiveReq: ToolApprovalRequest = {
      ...req,
      args: hookRes.modifiedArgs ?? req.args,
    };

    if (hookRes.action === "deny") {
      return {
        allowed: false,
        reason: hookRes.reason ?? "denied by plugin hook",
        modifiedArgs: effectiveReq.args,
      };
    }
    if (hookRes.action === "allow") {
      return { allowed: true, modifiedArgs: effectiveReq.args };
    }

    // 2. Check configured category permission policy
    const policy = this.config.permissions[req.category] ?? "ask";
    if (policy === "allow") {
      return { allowed: true, modifiedArgs: effectiveReq.args };
    }
    if (policy === "deny") {
      return {
        allowed: false,
        reason: `category "${req.category}" is denied by policy`,
        modifiedArgs: effectiveReq.args,
      };
    }

    // 3. Check session-level cached approval
    if (
      this.sessionApprovedTools.has(req.toolName) ||
      this.sessionApprovedCategories.has(req.category)
    ) {
      return { allowed: true, modifiedArgs: effectiveReq.args };
    }

    // 4. Delegate to active frontend approval handler (TUI / GUI / Web)
    if (!this.approvalHandler) {
      // Non-interactive headless mode: allow unless explicitly denied by config
      return { allowed: true, modifiedArgs: effectiveReq.args };
    }

    const decision = await this.approvalHandler(effectiveReq);
    if (decision === "allow_session") {
      this.sessionApprovedTools.add(req.toolName);
      return { allowed: true, modifiedArgs: effectiveReq.args };
    }
    if (decision === "allow") {
      return { allowed: true, modifiedArgs: effectiveReq.args };
    }
    return {
      allowed: false,
      reason: "denied by user",
      modifiedArgs: effectiveReq.args,
    };
  }
}
