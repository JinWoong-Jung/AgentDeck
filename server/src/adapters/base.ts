import type { AccountState, LoginFlow,
  AgentInfo, AgentKind, AgentUsage, EventBody, ExistingSession, FileDiff, PermissionChoice, SessionMeta, SessionState, SlashCommand, ToolKind, VersionInfo,
} from '../../../shared/types.js';

/** What an agent runtime reports back to its session. */
export interface AgentSink {
  emit(body: EventBody): void;
  setState(state: SessionState): void;
  patchMeta(patch: Partial<SessionMeta>): void;
  /** Team operations, scoped to this session. Lets a lead hand work to its sub-agents. */
  team: TeamApi;
}

export interface TeamMember {
  id: string;
  name: string;
  agent: AgentKind;
  isLead: boolean;
  role?: string;
  task?: string;
  state: SessionState;
  pending: number;
  /** id of the member it works under (null for the main agent) */
  managerId: string | null;
}

export interface TeamSelf {
  id: string;
  name: string;
  isLead: boolean;
  role?: string;
  task?: string;
  leadName?: string;
  /** the agent this one works under, and whether that is the main agent */
  managerName?: string;
  managerIsLead?: boolean;
  /** whether sub-agents work under this one */
  hasReports: boolean;
  teamName?: string;
  goal?: string;
}

export interface TeamApi {
  /** null when this session is not part of a team */
  self(): TeamSelf | null;
  members(): TeamMember[];
  /** latest reply of a member (text of the last finished turn) */
  lastReply(target: string): string;
  /** send work to a member; with wait, resolves with its reply once its turn ends */
  delegate(target: string, message: string, wait: boolean): Promise<string>;
  /** send a message to the agent this one works under */
  report(message: string): Promise<string>;
}

export interface Attachment { path: string; mime: string }

export interface PermissionAnswer {
  choice: PermissionChoice;
  message?: string;
  answers?: Record<string, string[]>;
  nextMode?: string;
}

/** One live agent conversation. */
export interface AgentRuntime {
  send(text: string, images: Attachment[]): Promise<void>;
  interrupt(): Promise<void>;
  answer(reqId: string, ans: PermissionAnswer): boolean;
  setMode(mode: string): Promise<void>;
  setModel(model: string): Promise<void>;
  setEffort(effort: string): Promise<void>;
  close(): void;
  /** the session joined or left a team, or its role changed */
  teamChanged?(): void;
  /** restart the agent process (now if idle, else after this turn) so it picks up a new binary */
  reload?(): void;
  /** run a "/" command natively; false means "not mine, send it as text" */
  command?(name: string, args: string): Promise<boolean>;
}

export interface AgentDriver {
  kind: AgentKind;
  info(): Promise<AgentInfo>;
  create(meta: SessionMeta, sink: AgentSink): AgentRuntime;
  listExisting(cwd?: string): Promise<ExistingSession[]>;
  loadHistory(id: string, cwd?: string): Promise<EventBody[]>;
  /**
   * Follow a conversation that is also used outside AgentDeck (e.g. the same session in a terminal):
   * the file to watch, and the events written after `cursor`. Without a cursor, only the current end is returned.
   */
  transcriptPath?(id: string, cwd: string): Promise<string | null>;
  readTranscript?(id: string, cwd: string, cursor?: string): Promise<{ events: EventBody[]; cursor: string }>;
  /** plan usage: how much of each rate-limit window is used and when it resets */
  usage?(): Promise<AgentUsage>;
  /** the CLI version in use and whether it can be updated from here */
  version?(): Promise<VersionInfo>;
  /** update the CLI; resolves with the command output */
  update?(): Promise<string>;
  /** drop the long-lived agent process so the next use starts the new binary */
  restart?(): void;
  /** the "/" commands available in a session */
  commands?(meta: SessionMeta): Promise<SlashCommand[]>;
  /** the signed-in account, and a sign-in that is in progress */
  account?(): Promise<AccountState>;
  /** start signing in; the user opens the URL in any browser */
  login?(): Promise<LoginFlow>;
  /** Claude: the code the sign-in page showed */
  loginCode?(code: string): Promise<void>;
  cancelLogin?(): void;
  logout?(): Promise<void>;
  shutdown(): void;
}

// ---------- helpers shared by adapters ----------

export function truncate(s: string | undefined | null, max = 30000): string | undefined {
  if (s == null) return undefined;
  if (s.length <= max) return s;
  const head = s.slice(0, Math.floor(max * 0.4));
  const tail = s.slice(-Math.floor(max * 0.6));
  return `${head}\n\n… ${s.length - max} characters omitted …\n\n${tail}`;
}

export function simpleDiff(path: string, oldText: string, newText: string): FileDiff {
  const o = oldText ? oldText.split('\n') : [];
  const n = newText ? newText.split('\n') : [];
  const body = [`@@ -1,${o.length} +1,${n.length} @@`, ...o.map((l) => '-' + l), ...n.map((l) => '+' + l)].join('\n');
  return { path, kind: oldText ? 'update' : 'add', diff: body };
}

export function toolKindFromName(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  switch (name) {
    case 'Bash': case 'BashOutput': case 'KillShell': case 'PowerShell': case 'Monitor': return 'bash';
    case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': return 'edit';
    case 'Read': case 'LSP': return 'read';
    case 'Glob': case 'Grep': case 'ToolSearch': return 'search';
    case 'WebFetch': case 'WebSearch': return 'web';
    case 'Task': case 'Agent': return 'task';
    default: return 'other';
  }
}
