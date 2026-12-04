import { dirname, join } from "node:path";
import type { AgentConfig } from "../config/types.js";
import type { PluginHost } from "../plugins/host.js";
import { analyzeBashCommand } from "./bash-policy.js";
import type {
  PermissionPolicy,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolCategory,
} from "./types.js";
import { inspectScopedPath, type WorkspaceContext } from "./workspace.js";

export interface ToolAuthorizationResult {
  allowed: boolean;
  reason?: string;
  modifiedArgs?: Record<string, unknown>;
  /** True ONLY when outside-workspace access was explicitly authorized for this call */
  allowOutsideWorkspace?: boolean;
}

export type ToolApprovalHandler = (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>;

const PATH_SCOPED_FILE_TOOLS = new Set(["read", "write", "edit", "grep", "glob"]);
const WRITE_FILE_TOOLS = new Set(["write", "edit"]);

/**
 * Unified tool authorization pipeline shared by SessionRuntime and SubAgentManager:
 * 1. Plugin `beforeToolCall` hooks (can allow, deny, or rewrite args)
 * 2. Outside-workspace & symlink-escape detection for file tools (explicit approval required)
 * 3. Bash risk classification (`read_only` / `mutating` / `dangerous` / outside-workspace)
 * 4. Configured category policy -> session-scoped approval cache -> interactive frontend handler
 */
export class ToolAuthorizer {
  private readonly sessionApprovedCategories = new Set<ToolCategory>();
  private readonly sessionApprovedTools = new Set<string>();
  private readonly sessionApprovedScopes = new Set<string>();
  private approvalHandler: ToolApprovalHandler | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly pluginHost: PluginHost,
    private readonly workspace?: WorkspaceContext,
  ) {}

  setApprovalHandler(handler: ToolApprovalHandler | null): void {
    this.approvalHandler = handler;
  }

  resetSessionApprovals(): void {
    this.sessionApprovedCategories.clear();
    this.sessionApprovedTools.clear();
    this.sessionApprovedScopes.clear();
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

    // 2. Inspect path-scoped built-in file tools for outside-workspace access & symlink escapes
    if (this.workspace && PATH_SCOPED_FILE_TOOLS.has(effectiveReq.toolName)) {
      const pathCheck = await this.authorizeFilePath(effectiveReq);
      if (pathCheck) {
        return pathCheck;
      }
    }

    // 3. Classify bash commands (read_only vs mutating vs dangerous vs outside-workspace)
    if (effectiveReq.toolName === "bash" && typeof effectiveReq.args.command === "string") {
      return await this.authorizeBash(effectiveReq, effectiveReq.args.command);
    }

    // 3b. Read-only sub-agent delegation inherits `read` privilege (all child tool calls still go through ToolAuthorizer)
    if (effectiveReq.toolName === "spawn_subagent" || effectiveReq.toolName === "spawn_subagents") {
      const isReadOnlyDelegation = this.isReadOnlySubAgentRequest(effectiveReq);
      const effectiveCategory: ToolCategory = isReadOnlyDelegation ? "read" : effectiveReq.category;
      return await this.evaluatePolicy({
        req: effectiveReq,
        policy: this.getCategoryPolicy(effectiveCategory),
        cacheKey: `tool:${effectiveReq.toolName}:${effectiveCategory}`,
        categoryFallback: effectiveCategory,
      });
    }

    // 4. Standard category permission policy
    const policy = this.getCategoryPolicy(effectiveReq.category);
    return await this.evaluatePolicy({
      req: effectiveReq,
      policy,
      cacheKey: `tool:${effectiveReq.toolName}`,
      categoryFallback: effectiveReq.category,
    });
  }

  private isReadOnlySubAgentRequest(req: ToolApprovalRequest): boolean {
    const isTaskReadOnly = (item: unknown): boolean => {
      if (!item || typeof item !== "object") return false;
      const obj = item as Record<string, unknown>;
      return obj.readOnly === true || obj.role === "research";
    };
    if (req.toolName === "spawn_subagent") {
      return isTaskReadOnly(req.args);
    }
    if (req.toolName === "spawn_subagents" && Array.isArray(req.args.tasks)) {
      return req.args.tasks.length > 0 && req.args.tasks.every(isTaskReadOnly);
    }
    return false;
  }

  private getCategoryPolicy(category: ToolCategory): PermissionPolicy {
    return this.config.permissions[category] ?? "ask";
  }

  /**
   * Checks file tool target paths via `realpathSync`.
   * Returns null when the path is safely inside workspaceRoot (letting normal category policy run),
   * or returns an authorization decision when the path is outside workspace or escapes via symlink.
   */
  private async authorizeFilePath(
    req: ToolApprovalRequest,
  ): Promise<ToolAuthorizationResult | null> {
    const workspace = this.workspace;
    if (!workspace) return null;

    const rawPath = typeof req.args.path === "string" ? req.args.path.trim() : "";
    if (!rawPath) return null;

    const extraAllowedRoots = [...(this.config.permissions.allowedExternalRoots ?? [])];
    if (req.toolName === "read") {
      extraAllowedRoots.push(join(workspace.scratchRootDir, req.sessionId));
    }

    const inspection = inspectScopedPath(rawPath, workspace.workspaceRoot, extraAllowedRoots);
    if (inspection.insideAllowed) {
      return null;
    }

    const isWrite = WRITE_FILE_TOOLS.has(req.toolName);
    const opLabel = isWrite ? "write" : "read";
    const policy = isWrite
      ? this.config.permissions.outsideWorkspaceWrite
      : this.config.permissions.outsideWorkspaceRead;

    const reason = inspection.viaSymlinkEscape
      ? `Symlink escapes workspace (${opLabel}): ${rawPath} -> ${inspection.realPath}`
      : `Outside workspace (${opLabel}): ${inspection.realPath}`;

    // Symlink escapes NEVER use session-level caching; direct external paths cache per parent directory + op
    const cacheKey = inspection.viaSymlinkEscape
      ? null
      : `ext:${opLabel}:${dirname(inspection.realPath)}`;

    const res = await this.evaluatePolicy({
      req: { ...req, reason },
      policy,
      cacheKey,
    });

    return {
      ...res,
      allowOutsideWorkspace: res.allowed,
    };
  }

  private async authorizeBash(
    req: ToolApprovalRequest,
    command: string,
  ): Promise<ToolAuthorizationResult> {
    const wsRoot = this.workspace?.workspaceRoot ?? process.cwd();
    const analysis = analyzeBashCommand(command, wsRoot);

    if (analysis.risk === "dangerous") {
      const reason = `[DANGEROUS] ${analysis.reasons.join("; ")}`;
      const policy: PermissionPolicy =
        this.config.permissions.execute === "deny"
          ? "deny"
          : this.config.permissions.execute === "allow"
            ? "allow"
            : "ask";
      // Dangerous commands NEVER cache for session and fail closed in headless mode
      return await this.evaluatePolicy({
        req: { ...req, reason },
        policy,
        cacheKey: null,
      });
    }

    if (analysis.referencesOutsideWorkspace) {
      const reason = `[outside workspace] ${analysis.reasons.join("; ")}`;
      const policy: PermissionPolicy =
        analysis.risk === "read_only"
          ? this.config.permissions.outsideWorkspaceRead
          : this.config.permissions.outsideWorkspaceWrite;
      // Outside-workspace commands require explicit approval (never bypass via in-workspace bash cache)
      return await this.evaluatePolicy({
        req: { ...req, reason },
        policy,
        cacheKey: null,
      });
    }

    if (analysis.risk === "read_only") {
      return await this.evaluatePolicy({
        req: { ...req, reason: "[read-only] Workspace inspection command" },
        policy: this.config.permissions.executeReadOnly,
        cacheKey: "bash:read_only",
      });
    }

    return await this.evaluatePolicy({
      req: { ...req, reason: "[execute] Mutating workspace command" },
      policy: this.config.permissions.execute,
      cacheKey: "bash:mutating",
    });
  }

  private async evaluatePolicy(params: {
    req: ToolApprovalRequest;
    policy: PermissionPolicy;
    cacheKey: string | null;
    categoryFallback?: ToolCategory;
  }): Promise<ToolAuthorizationResult> {
    const { req, policy, cacheKey, categoryFallback } = params;

    if (policy === "allow") {
      return { allowed: true, modifiedArgs: req.args };
    }
    if (policy === "deny") {
      return {
        allowed: false,
        reason: req.reason
          ? `${req.reason} (denied by policy)`
          : `category "${req.category}" is denied by policy`,
        modifiedArgs: req.args,
      };
    }

    // Check scoped session-level cached approval
    if (cacheKey && this.sessionApprovedScopes.has(cacheKey)) {
      return { allowed: true, modifiedArgs: req.args };
    }
    if (
      categoryFallback &&
      (this.sessionApprovedTools.has(req.toolName) ||
        this.sessionApprovedCategories.has(categoryFallback))
    ) {
      return { allowed: true, modifiedArgs: req.args };
    }

    // Strict fail-closed in headless mode: never silently approve "ask" tools without a user/config grant
    if (!this.approvalHandler) {
      const detail = req.reason ?? `category "${req.category}" requires approval`;
      return {
        allowed: false,
        reason: `${detail} (headless mode denies by default; pass --auto-approve or configure permissions to allow)`,
        modifiedArgs: req.args,
      };
    }

    const decision = await this.approvalHandler(req);
    if (decision === "allow_session") {
      if (cacheKey) {
        this.sessionApprovedScopes.add(cacheKey);
      }
      if (categoryFallback) {
        this.sessionApprovedTools.add(req.toolName);
      }
      return { allowed: true, modifiedArgs: req.args };
    }
    if (decision === "allow") {
      return { allowed: true, modifiedArgs: req.args };
    }
    return {
      allowed: false,
      reason: req.reason ? `denied by user (${req.reason})` : "denied by user",
      modifiedArgs: req.args,
    };
  }
}
