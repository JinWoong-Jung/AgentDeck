import type {
  AgentInfo, AgentKind, EventBody, ExistingSession, FileDiff, PermissionChoice, SessionMeta, SessionState, ToolKind,
} from '../../../shared/types.js';

/** What an agent runtime reports back to its session. */
export interface AgentSink {
  emit(body: EventBody): void;
  setState(state: SessionState): void;
  patchMeta(patch: Partial<SessionMeta>): void;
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
  close(): void;
}

export interface AgentDriver {
  kind: AgentKind;
  info(): Promise<AgentInfo>;
  create(meta: SessionMeta, sink: AgentSink): AgentRuntime;
  listExisting(cwd?: string): Promise<ExistingSession[]>;
  loadHistory(id: string, cwd?: string): Promise<EventBody[]>;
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
