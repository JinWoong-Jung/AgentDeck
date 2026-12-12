// Shared between server and web. Every agent (Claude Code, Codex) is translated
// into this one event vocabulary, so the UI never needs to know which agent it shows.

export type AgentKind = 'claude' | 'codex';

export type SessionState = 'starting' | 'idle' | 'running' | 'waiting' | 'error' | 'stopped';

/** a team message not delivered yet: receiving it would make the agent read its whole conversation again */
export interface HeldMessage { id: string; from: { id: string; name: string }; text: string; at: number; contextTokens: number; labeled?: boolean }

export interface SessionMeta {
  id: string;
  agent: AgentKind;
  title: string;
  cwd: string;
  model?: string;
  /** reasoning effort; missing means the agent's default */
  effort?: string;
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
  /** messages from other agents kept until the user lets them through: this conversation is long and its cache has expired */
  held?: HeldMessage[];
  /** pinned to the top of the session list */
  pinned?: boolean;
  /** when turns made outside AgentDeck (e.g. the same conversation in a terminal) last showed up */
  externalAt?: number;
  /** position in the agent's own transcript up to which AgentDeck has shown everything */
  syncCursor?: string;
}

/** A sub-agent in a team, with what it was asked to do. */
export interface TeamMemberRef {
  sessionId: string;
  /** short role label, e.g. "코드 작업" */
  role?: string;
  /** the detailed task given to this sub-agent */
  task?: string;
  /** the sub-agent this one works under; missing means it works under the main agent */
  parentId?: string;
}

/**
 * A team is built on its own page from sessions that are already open:
 * one main agent (lead) plus sub-agents. A session belongs to at most one team.
 */
export interface Team {
  id: string;
  name: string;
  /** what the whole team works toward; given to the lead */
  goal?: string;
  leadId: string | null;
  members: TeamMemberRef[];
  createdAt: number;
  updatedAt: number;
}

export interface UsageWindow {
  /** e.g. "5시간", "주간", "주간 · Opus" */
  label: string;
  /** 0-100, null when unknown */
  usedPercent: number | null;
  /** epoch ms */
  resetsAt: number | null;
}

export interface AgentUsage {
  agent: AgentKind;
  windows: UsageWindow[];
  plan?: string;
  error?: string;
  updatedAt: number;
}

// ---------- accounts ----------

export interface LoginFlow {
  /** open this in a browser */
  url: string;
  /** Codex: the one-time code to type on that page */
  userCode?: string;
  /** Claude: the page shows a code that must be pasted back here */
  needsCode: boolean;
  startedAt: number;
  /** set when the flow ended; done without error means signed in */
  done?: boolean;
  error?: string;
}

export interface AccountState {
  agent: AgentKind;
  /** null: could not tell (CLI missing, error) */
  loggedIn: boolean | null;
  email?: string;
  org?: string;
  plan?: string;
  /** how it is signed in, e.g. claude.ai, API key */
  method?: string;
  error?: string;
  login?: LoginFlow;
}

// ---------- preferences kept on the server (shared by every device) ----------

export interface AgentDefaults { model?: string; effort?: string; mode?: string }
export type NotifyKind = 'approval' | 'done' | 'error' | 'team';

export interface Prefs {
  defaults: { agent?: AgentKind; cwd?: string; claude?: AgentDefaults; codex?: AgentDefaults };
  notify: {
    approval: boolean; done: boolean; error: boolean; team: boolean;
    /** desktop notifications make a sound */
    sound: boolean;
    /** tz: the browser's getTimezoneOffset() when saved, so the server checks the user's own clock */
    quiet: { enabled: boolean; from: string; to: string; tz?: number };
  };
  /** the address phones use to reach this server (for the pairing QR) */
  publicUrl?: string;
}

/** an MCP server in the agent's own config */
export interface McpEntry {
  name: string;
  enabled: boolean;
  type: 'stdio' | 'http' | 'sse' | string;
  /** the command line, or the URL */
  target: string;
  /** Codex: whether the server is signed in (OAuth) */
  auth?: 'ok' | 'needed';
  /** where it is managed when AgentDeck cannot change it, e.g. claude.ai connectors */
  managed?: string;
}

/** live state of each MCP server: Claude from a short-lived CLI, Codex from its app-server */
export interface McpLive { name: string; status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'; error?: string; source?: string; url?: string; tools?: number }

export interface McpAddReq {
  name: string; type: 'stdio' | 'http'; command?: string; url?: string; env?: string[];
  /** a pre-registered OAuth client (e.g. Google Workspace), for servers that offer no automatic registration */
  clientId?: string; clientSecret?: string;
  /** the fixed localhost port that client's redirect URI names (Slack: 3118) */
  callbackPort?: number;
  /** a token sent as Authorization: Bearer (GitHub); fromGh takes it from the server's gh login instead */
  token?: string; tokenFromGh?: boolean;
}

/** Codex: an app (ChatGPT connector) the account can use; connected ones reach Codex without any setup */
export interface AppEntry { id: string; name: string; description?: string; logoUrl?: string; installUrl?: string; accessible: boolean; enabled: boolean }

/** signing an MCP server in: open url, then paste the address the browser ends on (unless it completes by itself) */
export interface McpAuthFlow {
  id: string; agent: AgentKind; name: string; url: string; startedAt: number; done?: boolean; error?: string;
  /** where the service sends the browser back (http://localhost:PORT/callback on the server); the Mac app forwards PORT over SSH */
  redirectUri?: string; callbackPort?: number;
}

export interface VersionInfo {
  /** what is running now */
  current: string;
  /** newest available, when known */
  latest?: string;
  /** where the binary comes from */
  source?: string;
  canUpdate: boolean;
  note?: string;
}

export interface UpdateStatus {
  agentdeck: VersionInfo & { commit?: string; behind?: number };
  claude: VersionInfo;
  codex: VersionInfo;
  /** an update is running right now */
  running?: string;
  log?: string;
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
  | { t: 'set_effort'; sessionId: string; effort: string }
  | { t: 'mark_read'; sessionId: string }
  /** which session this tab is showing and whether the tab is visible (suppresses push for it) */
  | { t: 'focus'; sessionId: string | null; visible: boolean }
  | { t: 'ping' };

export type ServerMsg =
  | { t: 'hello'; sessions: SessionMeta[]; teams: Team[]; version: string }
  | { t: 'team'; team: Team }
  | { t: 'team_removed'; teamId: string }
  | { t: 'usage'; usage: AgentUsage[] }
  | { t: 'session'; session: SessionMeta }
  | { t: 'session_removed'; sessionId: string }
  /** reset: replace what the client has (the timeline was reloaded from the agent's own record) */
  | { t: 'history'; sessionId: string; events: TimelineEvent[]; live: EventBody[]; reset?: boolean }
  | { t: 'event'; sessionId: string; event: TimelineEvent | (EventBody & { seq?: undefined; ts: number }) }
  | { t: 'error'; message: string }
  | { t: 'pong' };

export interface CreateSessionReq {
  agent: AgentKind;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: string;
  prompt?: string;
  images?: string[];
  title?: string;
  /** resume an existing Claude session id / Codex thread id */
  resumeId?: string;
  /** add to this team as a sub-agent */
  teamId?: string;
  /** with teamId: the sub-agent to put it under (default: the main agent) */
  parentId?: string;
  role?: string;
  task?: string;
  /** with a task: start working on it right away (default true) */
  start?: boolean;
}

/** how hard the model thinks: Claude low…max, Codex minimal…xhigh */
export interface EffortOption { id: string; label: string; description?: string }

export interface ModelOption {
  id: string; label: string; description?: string; isDefault?: boolean;
  /** effort levels this model takes; missing means the agent's list, empty means none */
  efforts?: EffortOption[];
  defaultEffort?: string;
}

export interface AgentInfo {
  agent: AgentKind;
  available: boolean;
  version?: string;
  error?: string;
  models: ModelOption[];
  /** effort levels for models that do not list their own */
  efforts?: EffortOption[];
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

/** a "/" command the agent understands */
export interface SlashCommand {
  name: string;
  description?: string;
  /** argument hint, e.g. "<model>" */
  hint?: string;
}

// ---------- where the plan's usage went (from the CLIs' transcripts) ----------

export interface UsageTokens { input: number; cacheWrite: number; cacheRead: number; output: number }

export interface UsageSession {
  agent: 'claude' | 'codex';
  /** the CLI's session id */
  id: string;
  /** AgentDeck's session, when it has one */
  deckId?: string;
  title: string;
  cwd?: string;
  requests: number;
  /** turns started by the user, and by another agent (team messages, reports) */
  turns: { user: number; team: number };
  tokens: UsageTokens;
  /** price-weighted size (input-token equivalents), to compare sessions */
  weight: number;
  /** requests that wrote 50k+ tokens to the cache: the conversation was read again from scratch */
  rebuilds: number;
  /** largest context one request carried */
  peakContext: number;
  models: string[];
  firstAt: number;
  lastAt: number;
}

export interface UsageRequest {
  agent: 'claude' | 'codex'; session: string; title: string; at: number; model?: string;
  trigger: 'user' | 'team' | 'subagent'; tokens: UsageTokens; weight: number; context: number;
}

export interface UsageReport {
  since: number; until: number; hours: number;
  sessions: UsageSession[];
  /** the heaviest single requests */
  top: UsageRequest[];
  totals: Record<'claude' | 'codex', { tokens: UsageTokens; weight: number; requests: number }>;
  files: number;
}
