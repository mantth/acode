import { z } from "zod";
import type { SessionMessageRecord, SessionRecord, SqliteStore } from "../storage/sqlite-store.js";
import type { ToolDefinition } from "./types.js";

export interface SendSessionMessageInput {
  workspaceId: string;
  fromSessionId: string;
  /** Target sibling session ID; omit or pass null with broadcast=true to broadcast */
  toSessionId?: string | null;
  broadcast?: boolean;
  topic?: string | null;
  content: string;
}

export type SessionMessageListener = (message: SessionMessageRecord) => void;

/**
 * Workspace-scoped cross-session message bus backed by SQLite.
 * Allows sibling sessions (e.g. parallel tabs, worktrees, or sub-agents) within the same
 * workspace to discover each other, exchange direct or broadcast messages, and receive
 * automatic unread message delivery on their next LLM step.
 */
export class SessionMessenger {
  private readonly listeners = new Set<SessionMessageListener>();

  constructor(private readonly sqlite: SqliteStore) {}

  subscribe(listener: SessionMessageListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listSiblingSessions(workspaceId: string, limit = 30): SessionRecord[] {
    return this.sqlite.listSessions(workspaceId, limit);
  }

  send(input: SendSessionMessageInput): SessionMessageRecord {
    const content = input.content.trim();
    if (!content) {
      throw new Error("Message content cannot be empty.");
    }

    const rawTarget = input.toSessionId?.trim() || null;
    const isBroadcast = Boolean(input.broadcast) || rawTarget === null;

    if (!isBroadcast && rawTarget) {
      if (rawTarget === input.fromSessionId) {
        throw new Error("Cannot send a direct message to the current session itself.");
      }
      const target = this.sqlite.getSession(rawTarget);
      if (!target || target.workspaceId !== input.workspaceId) {
        throw new Error(
          `Target session "${rawTarget}" was not found in the current workspace. Use session_list to inspect sibling sessions.`,
        );
      }
    }

    const record = this.sqlite.sendSessionMessage({
      workspaceId: input.workspaceId,
      fromSessionId: input.fromSessionId,
      toSessionId: isBroadcast ? null : rawTarget,
      topic: input.topic ?? null,
      content,
    });

    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Listener errors must never break message delivery
      }
    }

    return record;
  }

  listInbox(params: {
    workspaceId: string;
    sessionId: string;
    unreadOnly?: boolean;
    fromSessionId?: string;
    topic?: string;
    limit?: number;
  }): SessionMessageRecord[] {
    return this.sqlite.listSessionInbox(params);
  }

  markRead(sessionId: string, messageIds: string[]): number {
    return this.sqlite.markSessionMessagesRead(sessionId, messageIds);
  }

  /**
   * Reads unread messages for a session and marks them as read in one step.
   */
  drainUnread(workspaceId: string, sessionId: string, limit = 10): SessionMessageRecord[] {
    const unread = this.listInbox({
      workspaceId,
      sessionId,
      unreadOnly: true,
      limit,
    });
    if (unread.length > 0) {
      this.markRead(
        sessionId,
        unread.map((m) => m.id),
      );
    }
    return unread;
  }

  formatUnreadMessages(messages: SessionMessageRecord[]): string | null {
    if (messages.length === 0) return null;
    const lines = messages.map((m) => {
      const senderLabel = m.fromSessionTitle
        ? `${m.fromSessionId} (${m.fromSessionTitle})`
        : m.fromSessionId;
      const mode = m.toSessionId === null ? "broadcast" : "direct";
      const topicPart = m.topic ? `, topic=${m.topic}` : "";
      return `- [${m.createdAt}] from ${senderLabel} (${mode}${topicPart}, id=${m.id}):\n  ${m.content.replace(/\n/g, "\n  ")}`;
    });
    return `# Incoming Cross-Session Messages (Same Workspace)\n\nThe following messages were sent by sibling sessions in this workspace. You can reply using \`session_send\`.\n\n${lines.join("\n")}`;
  }
}

const SessionListParams = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum sessions to return (default 30)"),
});

const SessionSendParams = z.object({
  toSessionId: z
    .string()
    .optional()
    .describe("Target sibling session ID in the same workspace. Omit when broadcast=true."),
  broadcast: z
    .boolean()
    .optional()
    .describe("When true, broadcast the message to all other sessions in the same workspace."),
  topic: z
    .string()
    .optional()
    .describe("Optional short topic/tag (e.g. 'api-contract', 'status', 'handoff')."),
  content: z.string().min(1).describe("Message body to send to the sibling session(s)."),
});

const SessionInboxParams = z.object({
  unreadOnly: z.boolean().optional().describe("Only return unread messages (default: true)."),
  markRead: z.boolean().optional().describe("Mark returned messages as read (default: true)."),
  fromSessionId: z.string().optional().describe("Optional filter by sender session ID."),
  topic: z.string().optional().describe("Optional filter by message topic."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Max messages to return (default: 20)."),
});

export function createSessionMessagingTools(messenger: SessionMessenger): ToolDefinition[] {
  const sessionListTool: ToolDefinition<typeof SessionListParams> = {
    name: "session_list",
    description:
      "List sibling sessions in the current workspace so you can coordinate or send messages via session_send.",
    category: "read",
    group: "agent",
    parameters: SessionListParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof SessionListParams>;
      const sessions = messenger.listSiblingSessions(ctx.workspaceId, args.limit ?? 30);
      if (sessions.length === 0) {
        return { content: "No sessions found in the current workspace." };
      }
      const lines = sessions.map((s) => {
        const currentTag = s.sessionId === ctx.sessionId ? " [current]" : "";
        const branchTag = s.worktreeBranch ? ` branch=${s.worktreeBranch}` : "";
        return `- ${s.sessionId}${currentTag} | title="${s.title}" | role=${s.role} | model=${s.model}${branchTag} | updated=${s.updatedAt}`;
      });
      return {
        content: `Sessions in current workspace (${sessions.length}):\n${lines.join("\n")}`,
      };
    },
  };

  const sessionSendTool: ToolDefinition<typeof SessionSendParams> = {
    name: "session_send",
    description:
      "Send a direct message to a sibling session in the same workspace (using toSessionId) or broadcast to all sibling sessions (broadcast=true).",
    category: "custom",
    group: "agent",
    parameters: SessionSendParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof SessionSendParams>;
      if (!args.broadcast && !args.toSessionId?.trim()) {
        return {
          content: "Provide either 'toSessionId' (direct message) or 'broadcast: true'.",
          isError: true,
        };
      }
      try {
        const record = messenger.send({
          workspaceId: ctx.workspaceId,
          fromSessionId: ctx.sessionId,
          toSessionId: args.toSessionId,
          broadcast: args.broadcast,
          topic: args.topic,
          content: args.content,
        });
        const targetDesc = record.toSessionId
          ? `session ${record.toSessionId}`
          : "all sibling sessions in this workspace (broadcast)";
        const topicNote = record.topic ? ` [topic=${record.topic}]` : "";
        return {
          content: `Sent cross-session message ${record.id}${topicNote} to ${targetDesc}.`,
        };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };

  const sessionInboxTool: ToolDefinition<typeof SessionInboxParams> = {
    name: "session_inbox",
    description:
      "Read direct or broadcast messages sent by sibling sessions in the current workspace.",
    category: "read",
    group: "agent",
    parameters: SessionInboxParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof SessionInboxParams>;
      const unreadOnly = args.unreadOnly ?? true;
      const markRead = args.markRead ?? true;
      const items = messenger.listInbox({
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
        unreadOnly,
        fromSessionId: args.fromSessionId,
        topic: args.topic,
        limit: args.limit ?? 20,
      });

      if (items.length === 0) {
        return {
          content: unreadOnly
            ? "No unread cross-session messages."
            : "No cross-session messages found.",
        };
      }

      if (markRead) {
        const unreadIds = items.filter((m) => !m.readAt).map((m) => m.id);
        if (unreadIds.length > 0) {
          messenger.markRead(ctx.sessionId, unreadIds);
        }
      }

      const lines = items.map((m) => {
        const sender = m.fromSessionTitle
          ? `${m.fromSessionId} (${m.fromSessionTitle})`
          : m.fromSessionId;
        const mode = m.toSessionId === null ? "broadcast" : "direct";
        const topicStr = m.topic ? ` topic=${m.topic}` : "";
        const status = m.readAt ? "read" : "unread";
        return `[${m.id}] (${mode}, ${status}${topicStr}) from ${sender} at ${m.createdAt}:\n${m.content}`;
      });
      return { content: lines.join("\n\n") };
    },
  };

  return [sessionListTool, sessionSendTool, sessionInboxTool];
}
