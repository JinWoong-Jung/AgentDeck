// Shared between server and web. Every agent (Claude Code, Codex) is translated
// into this one event vocabulary, so the UI never needs to know which agent it shows.

export type AgentKind = 'claude' | 'codex';

export type SessionState = 'starting' | 'idle' | 'running' | 'waiting' | 'error' | 'stopped';

export interface SessionMeta {
  id: string;
  agent: AgentKind;
  title: string;
  cwd: string;
  model?: string;
  /** Claude: PermissionMode. Codex: 'read-only' | 'auto' | 'full-access'. */
  mode: string;
  /** Claude session_id / Codex thread id, once known. Used to resume. */
  agentSessionId?: string;
  state: SessionState;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  /** Pending approvals / questions the user has to answer. */
  pending: number;
  /** Set when the last turn ended and the user has not opened the session since. */
  unread?: boolean;
  gitBranch?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number; contextTokens?: number; contextWindow?: number };
  slashCommands?: string[];
  /** Team: the lead session this one works under (sub-agent). Leads have none. */
  parentId?: string;
  /** Team: short role label, e.g. "코드 작업" */
  role?: string;
  /** Team: the detailed task given to this sub-agent */
  task?: string;
}

export type ToolKind = 'bash' | 'edit' | 'read' | 'search' | 'web' | 'task' | 'mcp' | 'other';

export interface FileDiff {
  path: string;
  kind: 'add' | 'delete' | 'update';
  /** unified diff body (may be empty for add/delete when not available) */
  diff: string;
}

export interface PlanStep { text: string; status: 'pending' | 'inProgress' | 'completed' }

export interface Question {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
  allowOther?: boolean;
}

export type PermissionChoice = 'allow' | 'allow_session' | 'deny';

/**
 * Body of a timeline event. `seq` and `ts` are added by the store.
 * Events whose kind ends in `_delta` are live-only (never persisted).
 */
export type EventBody =
  | { kind: 'user_message'; text: string; images?: string[]; queued?: boolean; from?: { id: string; name: string } }
  | { kind: 'assistant_delta'; itemId: string; text: string; parent?: string }
  | { kind: 'assistant_message'; itemId: string; text: string; parent?: string }
  | { kind: 'reasoning_delta'; itemId: string; text: string }
  | { kind: 'reasoning'; itemId: string; text: string }
  | { kind: 'tool_start'; itemId: string; tool: ToolKind; name: string; title: string; input?: unknown; diffs?: FileDiff[]; parent?: string }
  | { kind: 'tool_output_delta'; itemId: string; text: string }
  | { kind: 'tool_end'; itemId: string; ok: boolean; output?: string; diffs?: FileDiff[]; exitCode?: number | null; durationMs?: number | null }
  | { kind: 'plan'; steps: PlanStep[]; explanation?: string | null }
  | {
      kind: 'permission_request';
      reqId: string;
      /** 'tool' = generic tool approval, 'plan' = approve a plan, 'question' = answer questions */
      type: 'tool' | 'plan' | 'question';
      title: string;
      tool?: ToolKind;
      name?: string;
      detail?: string;
      input?: unknown;
      diffs?: FileDiff[];
      questions?: Question[];
      plan?: string;
      canAllowSession?: boolean;
    }
  | { kind: 'permission_resolved'; reqId: string; decision: string }
  | { kind: 'turn_start' }
  | { kind: 'turn_end'; status: 'completed' | 'interrupted' | 'failed'; error?: string; durationMs?: number; costUsd?: number; inputTokens?: number; outputTokens?: number }
  | { kind: 'info'; text: string; level?: 'info' | 'warn' | 'error' }
  | { kind: 'meta'; patch: Partial<SessionMeta> };

export type TimelineEvent = EventBody & { seq: number; ts: number };

// ---------------- WebSocket protocol ----------------

export type ClientMsg =
  | { t: 'subscribe'; sessionId: string; afterSeq?: number }
  | { t: 'unsubscribe'; sessionId: string }
  | { t: 'send'; sessionId: string; text: string; images?: string[]; clientId?: string }
  | { t: 'interrupt'; sessionId: string }
  | { t: 'permission'; sessionId: string; reqId: string; choice: PermissionChoice; message?: string; answers?: Record<string, string[]>; nextMode?: string }
  | { t: 'set_mode'; sessionId: string; mode: string }
  | { t: 'set_model'; sessionId: string; model: string }
  | { t: 'mark_read'; sessionId: string }
  /** which session this tab is showing and whether the tab is visible (suppresses push for it) */
  | { t: 'focus'; sessionId: string | null; visible: boolean }
  | { t: 'ping' };

export type ServerMsg =
  | { t: 'hello'; sessions: SessionMeta[]; version: string }
  | { t: 'session'; session: SessionMeta }
  | { t: 'session_removed'; sessionId: string }
  | { t: 'history'; sessionId: string; events: TimelineEvent[]; live: EventBody[] }
  | { t: 'event'; sessionId: string; event: TimelineEvent | (EventBody & { seq?: undefined; ts: number }) }
  | { t: 'error'; message: string }
  | { t: 'pong' };

export interface CreateSessionReq {
  agent: AgentKind;
  cwd: string;
  model?: string;
  mode?: string;
  prompt?: string;
  images?: string[];
  title?: string;
  /** resume an existing Claude session id / Codex thread id */
  resumeId?: string;
  /** create as a sub-agent of this lead session */
  parentId?: string;
  role?: string;
  task?: string;
  /** with a task: start working on it right away (default true) */
  start?: boolean;
}

export interface ModelOption { id: string; label: string; description?: string; isDefault?: boolean }

export interface AgentInfo {
  agent: AgentKind;
  available: boolean;
  version?: string;
  error?: string;
  models: ModelOption[];
  modes: { id: string; label: string; description: string }[];
  defaultMode: string;
}

export interface ExistingSession {
  agent: AgentKind;
  id: string;
  title: string;
  cwd?: string;
  updatedAt: number;
  gitBranch?: string;
}
