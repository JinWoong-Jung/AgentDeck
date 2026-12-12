import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  query, listSessions, getSessionMessages, createSdkMcpServer, tool,
  type Query, type SDKMessage, type SDKUserMessage, type PermissionMode, type PermissionResult, type PermissionUpdate,
} from '@anthropic-ai/claude-agent-sdk';
import type { AccountState, McpLive, AgentInfo, AgentUsage, LoginFlow, EventBody, ExistingSession, FileDiff, SessionMeta, Question, SlashCommand, UsageWindow, VersionInfo } from '../../../shared/types.js';
import { type BinChoice, bundledClaudeExe, installManaged, npmBin, npmLatest, pickClaude, run, withTimeout } from '../bins.js';
import {
  type AgentDriver, type AgentRuntime, type AgentSink, type Attachment, type PermissionAnswer, type TeamApi,
  simpleDiff, toolKindFromName, truncate,
} from './base.js';

const MODES: AgentInfo['modes'] = [
  { id: 'default', label: 'Ask', description: '파일 수정과 명령 실행 전에 매번 묻습니다' },
  { id: 'acceptEdits', label: 'Accept edits', description: '파일 수정은 자동 승인, 명령은 묻습니다' },
  { id: 'plan', label: 'Plan', description: '읽기만 하고 계획을 세운 뒤 승인을 받습니다' },
  { id: 'auto', label: 'Auto', description: '분류기가 안전한 작업은 자동 승인합니다' },
  { id: 'bypassPermissions', label: 'Bypass', description: '모든 권한 확인을 건너뜁니다 (주의)' },
];

const FALLBACK_MODELS = [
  { id: '', label: 'Default', description: '계정 기본 모델', isDefault: true },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];

// Claude Code's effort levels; a model without a level runs at the nearest one it has
const EFFORTS = [
  { id: 'low', label: 'Low', description: '빠르고 가볍게. 간단한 작업' },
  { id: 'medium', label: 'Medium', description: '속도와 품질의 균형' },
  { id: 'high', label: 'High', description: '깊게 생각합니다' },
  { id: 'xhigh', label: 'Extra high', description: '더 깊게. 지원하지 않는 모델은 High' },
  { id: 'max', label: 'Max', description: '가장 깊게. 이 세션에만 적용, 토큰을 많이 씁니다' },
];

/** Async queue used as the streaming prompt of a Claude query. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private done = false;
  push(m: SDKUserMessage) {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w({ value: m, done: false }); }
    else this.items.push(m);
  }
  end() {
    this.done = true;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w({ value: undefined as any, done: true }); }
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.done) return Promise.resolve({ value: undefined as any, done: true });
        return new Promise((r) => { this.waiter = r; });
      },
    };
  }
}

interface Pending {
  resolve: (r: PermissionResult) => void;
  toolName: string;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  toolUseID: string;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b: any) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
  }
  return '';
}

function describeTool(name: string, input: any): { title: string; diffs?: FileDiff[] } {
  const short = (s: string) => (s && s.length > 160 ? s.slice(0, 160) + '…' : s);
  switch (name) {
    case 'Bash': return { title: short(input?.command ?? '') };
    case 'Read': return { title: input?.file_path ?? '' };
    case 'Write': return { title: input?.file_path ?? '', diffs: [simpleDiff(input?.file_path, '', String(input?.content ?? ''))] };
    case 'Edit': return { title: input?.file_path ?? '', diffs: [simpleDiff(input?.file_path, String(input?.old_string ?? ''), String(input?.new_string ?? ''))] };
    case 'MultiEdit': return {
      title: input?.file_path ?? '',
      diffs: (input?.edits ?? []).map((e: any) => simpleDiff(input?.file_path, String(e.old_string ?? ''), String(e.new_string ?? ''))),
    };
    case 'NotebookEdit': return { title: input?.notebook_path ?? '' };
    case 'Glob': return { title: input?.pattern ?? '' };
    case 'Grep': return { title: `${input?.pattern ?? ''}${input?.path ? '  in ' + input.path : ''}` };
    case 'WebFetch': return { title: input?.url ?? '' };
    case 'WebSearch': return { title: input?.query ?? '' };
    case 'Task': case 'Agent': return { title: input?.description ?? input?.subagent_type ?? '' };
    case 'Skill': return { title: input?.skill ?? input?.command ?? '' };
    case 'mcp__agentdeck__delegate': return { title: `${input?.agent ?? ''}${input?.wait ? ' (결과 대기)' : ''} · ${short(String(input?.message ?? ''))}` };
    case 'mcp__agentdeck__read_result': return { title: String(input?.agent ?? '') };
    case 'mcp__agentdeck__report_to_lead': return { title: short(String(input?.message ?? '')) };
    case 'mcp__agentdeck__team_status': return { title: '' };
    default: {
      const s = input && typeof input === 'object' ? JSON.stringify(input) : String(input ?? '');
      return { title: short(s) };
    }
  }
}

const TEAM_LABELS: Record<string, string> = {
  mcp__agentdeck__delegate: '팀 · 작업 맡기기',
  mcp__agentdeck__read_result: '팀 · 결과 읽기',
  mcp__agentdeck__report_to_lead: '팀 · 리더에게 보고',
  mcp__agentdeck__team_status: '팀 · 상태 확인',
};

function patchToDiff(path: string, structuredPatch: any[]): FileDiff | undefined {
  if (!Array.isArray(structuredPatch) || !structuredPatch.length) return undefined;
  const body = structuredPatch.map((h: any) =>
    [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...(h.lines ?? [])].join('\n')).join('\n');
  return { path, kind: 'update', diff: body };
}

/**
 * Translates Claude Agent SDK messages into AgentDeck events.
 * Shared by the live runtime and the history importer.
 */
class ClaudeTranslator {
  /** msgId -> queue of item ids streamed so far, by block type */
  private streamed = new Map<string, { text: string[]; thinking: string[] }>();
  private blockIds = new Map<string, string>(); // `${msgId}:${index}` -> itemId
  private currentMsg: string | null = null;
  hiddenTools = new Set<string>();
  toolNames = new Map<string, { name: string; input: any }>();

  constructor(public emit: (b: EventBody) => void) {}

  streamEvent(ev: any, parent: string | null) {
    if (parent) return; // subagent partials are skipped; their final messages are shown
    switch (ev.type) {
      case 'message_start': this.currentMsg = ev.message?.id ?? null; break;
      case 'content_block_start': {
        const t = ev.content_block?.type;
        if (!this.currentMsg || (t !== 'text' && t !== 'thinking')) break;
        const id = `${this.currentMsg}:${ev.index}`;
        this.blockIds.set(`${this.currentMsg}:${ev.index}`, id);
        const q = this.streamed.get(this.currentMsg) ?? { text: [], thinking: [] };
        (t === 'text' ? q.text : q.thinking).push(id);
        this.streamed.set(this.currentMsg, q);
        break;
      }
      case 'content_block_delta': {
        if (!this.currentMsg) break;
        const id = this.blockIds.get(`${this.currentMsg}:${ev.index}`);
        if (!id) break;
        if (ev.delta?.type === 'text_delta') this.emit({ kind: 'assistant_delta', itemId: id, text: ev.delta.text });
        else if (ev.delta?.type === 'thinking_delta') this.emit({ kind: 'reasoning_delta', itemId: id, text: ev.delta.thinking });
        break;
      }
    }
  }

  private takeId(msgId: string, type: 'text' | 'thinking'): string {
    const q = this.streamed.get(msgId);
    const id = q?.[type].shift();
    return id ?? `${msgId}:${type}:${randomUUID().slice(0, 8)}`;
  }

  assistant(msg: any, parent: string | null) {
    const m = msg.message ?? msg;
    const msgId: string = m.id ?? randomUUID();
    for (const block of m.content ?? []) {
      if (block.type === 'text') {
        if (!block.text?.trim()) { this.takeId(msgId, 'text'); continue; }
        this.emit({ kind: 'assistant_message', itemId: this.takeId(msgId, 'text'), text: block.text, parent: parent ?? undefined });
      } else if (block.type === 'thinking') {
        const id = this.takeId(msgId, 'thinking');
        if (block.thinking?.trim() && !parent) this.emit({ kind: 'reasoning', itemId: id, text: block.thinking });
      } else if (block.type === 'tool_use') {
        this.toolUse(block.id, block.name, block.input, parent);
      }
    }
  }

  toolUse(id: string, name: string, input: any, parent: string | null) {
    this.toolNames.set(id, { name, input });
    if (name === 'TodoWrite') {
      this.hiddenTools.add(id);
      const steps = (input?.todos ?? []).map((t: any) => ({
        text: t.content ?? t.activeForm ?? '',
        status: t.status === 'in_progress' ? 'inProgress' : t.status === 'completed' ? 'completed' : 'pending',
      }));
      this.emit({ kind: 'plan', steps });
      return;
    }
    if (name === 'AskUserQuestion' || name === 'ExitPlanMode') { this.hiddenTools.add(id); return; }
    const d = describeTool(name, input);
    this.emit({
      kind: 'tool_start', itemId: id, tool: toolKindFromName(name), name: TEAM_LABELS[name] ?? name, title: d.title,
      input, diffs: d.diffs, parent: parent ?? undefined,
    });
  }

  user(msg: any) {
    const m = msg.message ?? msg;
    const content = m.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== 'tool_result') continue;
      const id = block.tool_use_id;
      if (this.hiddenTools.has(id)) continue;
      const tur = msg.tool_use_result;
      let diffs: FileDiff[] | undefined;
      const info = this.toolNames.get(id);
      if (tur && typeof tur === 'object' && Array.isArray((tur as any).structuredPatch)) {
        const d = patchToDiff((tur as any).filePath ?? info?.input?.file_path ?? '', (tur as any).structuredPatch);
        if (d) diffs = [d];
      }
      let output = textOf(block.content);
      // Read results are noisy; keep them short in the timeline
      if (info?.name === 'Read') output = truncate(output, 4000) ?? '';
      this.emit({ kind: 'tool_end', itemId: id, ok: !block.is_error, output: truncate(output), diffs });
    }
  }
}

// ---------- team tools ----------
// A lead gets tools to hand work to its sub-agents (Claude or Codex sessions) and read their results.

const TEAM_PREFIX = 'mcp__agentdeck__';

function text(t: string) { return { content: [{ type: 'text' as const, text: t }] }; }

function teamServer(team: TeamApi) {
  const status = tool('team_status', '이 AgentDeck 팀의 이름·목표, 나의 위치, 팀원 구성(누가 누구 아래에서 일하는지, 역할·맡은 작업·현재 상태)을 봅니다.', {}, async () => {
    const me = team.self();
    const all = team.members();
    const head = me
      ? `팀: ${me.teamName}${me.goal ? `\n팀 목표: ${me.goal}` : ''}\n나: ${me.name} (${me.isLead ? '메인 에이전트'
        : `서브에이전트, ${me.managerIsLead ? '메인' : '상위'}: ${me.managerName ?? me.leadName ?? '-'}`})`
      : '';
    const line = (m: typeof all[number], depth: number) => {
      const pad = '  '.repeat(depth);
      return `${pad}- ${m.name}${m.id === me?.id ? ' (나)' : ''} (${m.agent === 'claude' ? 'Claude Code' : 'Codex'}${m.isLead ? ', 메인' : ''}) · 상태: ${m.state}${m.pending ? ` · 사용자 승인 대기 ${m.pending}건` : ''}`
        + (m.role ? `\n${pad}  역할: ${m.role}` : '') + (m.task && !m.isLead ? `\n${pad}  작업: ${m.task.slice(0, 600)}` : '');
    };
    // members as a tree: each one under the agent it works for
    const out: string[] = [];
    const walk = (managerId: string | null, depth: number) => {
      for (const m of all.filter((x) => x.managerId === managerId)) { out.push(line(m, depth)); walk(m.id, depth + 1); }
    };
    walk(null, 0);
    const mine = me ? all.filter((m) => m.managerId === me.id).map((m) => m.name) : [];
    const tail = me && mine.length ? `\ndelegate로 바로 맡길 수 있는 팀원: ${mine.join(', ')}` : '';
    return text([head, out.join('\n') + tail].filter(Boolean).join('\n\n') || '팀이 없습니다.');
  });
  const delegate = tool('delegate',
    '내 아래에서 일하는 서브에이전트에게 작업을 보냅니다. 서브에이전트는 별도 세션(자기 컨텍스트, 자기 폴더)에서 일합니다. '
    + 'wait=true면 그 작업이 끝날 때까지 기다렸다가 결과를 돌려받고(최대 10분), false면 바로 돌아오고 끝나면 결과가 새 메시지로 보고됩니다. '
    + '여러 서브에이전트에게 동시에 맡길 때는 wait=false로 보내세요.',
    { agent: z.string().describe('서브에이전트 이름 (team_status에 나온 이름)'), message: z.string().describe('맡길 작업. 필요한 맥락을 모두 담아 주세요.'), wait: z.boolean().optional() },
    async (a) => {
      try { return text(await team.delegate(a.agent, a.message, !!a.wait)); } catch (e: any) { return { ...text(String(e?.message ?? e)), isError: true }; }
    });
  const read = tool('read_result', '팀원의 가장 최근 작업 결과(마지막 답변)를 읽습니다.', { agent: z.string() }, async (a) => {
    try { return text(team.lastReply(a.agent) || '(아직 답변이 없습니다)'); } catch (e: any) { return { ...text(String(e?.message ?? e)), isError: true }; }
  });
  const report = tool('report_to_lead', '내가 속한 상위 에이전트(메인 또는 나를 맡긴 서브에이전트)에게 진행 상황이나 질문을 보냅니다. (서브에이전트용)', { message: z.string() }, async (a) => {
    try { return text(await team.report(a.message)); } catch (e: any) { return { ...text(String(e?.message ?? e)), isError: true }; }
  });
  return createSdkMcpServer({ name: 'agentdeck', version: '0.1.0', tools: [status, delegate, read, report] });
}

// Kept fixed per role on purpose: names, roles and goals live in team_status, so editing them
// does not change the system prompt and throw away the prompt cache of a long conversation.
function teamPrompt(team: TeamApi): string | undefined {
  const me = team.self();
  if (!me) return undefined;
  if (me.isLead) {
    return `# AgentDeck 팀\n당신은 AgentDeck 팀의 메인 에이전트입니다. 서브에이전트들이 각자 별도 세션에서 일합니다. `
      + `팀 이름·목표·팀원의 역할은 team_status로 확인하고, delegate로 역할에 맞는 일을 맡긴 뒤 결과를 종합하세요. `
      + `"[이름 보고 · …]"로 시작하는 메시지는 서브에이전트가 보낸 결과입니다. `
      + `서브에이전트는 각자 긴 대화를 다시 읽으며 일하므로, 꼭 필요한 팀원에게만, 한 번에 묶어서 맡기세요.`;
  }
  const base = `# AgentDeck 팀\n당신은 AgentDeck 팀의 서브에이전트입니다. 팀 이름·상위 에이전트·나의 역할과 맡은 작업은 team_status로 확인하세요. `
    + `상위 에이전트가 보낸 메시지에는 출처가 표시됩니다. 작업을 마치면 결과를 분명하게 정리해 답하세요(자동으로 상위 에이전트에게 전달됩니다). `
    + `상위 에이전트에게 따로 알릴 것이 있으면 report_to_lead를 쓰세요.`;
  if (!me.hasReports) return base;
  return base + `\n당신 아래에도 서브에이전트가 있습니다. 맡은 일 중 그들의 역할에 맞는 부분은 delegate로 나눠 맡기고, 결과를 모아 정리해 답하세요. `
    + `"[이름 보고 · …]"로 시작하는 메시지는 아래 서브에이전트가 보낸 결과입니다. 꼭 필요한 팀원에게만, 한 번에 묶어서 맡기세요.`;
}

// commands that only make sense in the terminal UI, or that AgentDeck does itself
const HIDDEN_COMMANDS = new Set(['color', 'focus', 'clear', 'rename', 'exit', 'quit', 'resume', 'login', 'logout', 'vim', 'terminal-setup']);

function toCommands(list: any[]): SlashCommand[] {
  return (list ?? []).filter((c) => c?.name && !HIDDEN_COMMANDS.has(c.name))
    .map((c) => ({ name: String(c.name), description: c.description || undefined, hint: c.argumentHint || undefined }));
}

class ClaudeRuntime implements AgentRuntime {
  private q: Query | null = null;
  private usage: NonNullable<SessionMeta['usage']>;
  private input: InputQueue | null = null;
  private running = false;
  private interrupting = false;
  private turnStartedAt = 0;
  private pending = new Map<string, Pending>();
  private tr: ClaudeTranslator;
  /** whether the running CLI was started allowing bypassPermissions (refused when running as root) */
  private bypassAllowed = false;
  /** true only when an API key pays per token; with a claude.ai subscription the SDK's dollar figure is just an estimate */
  private apiBilled = false;

  constructor(private meta: SessionMeta, private sink: AgentSink, private bin?: string, private onRateLimit?: () => void) {
    this.tr = new ClaudeTranslator((b) => this.sink.emit(b));
    this.usage = { ...(meta.usage ?? {}) };
  }

  /** how full the context window is; 'summary' uses the last response's usage, so no API call */
  private async refreshContext() {
    const q = this.q;
    if (!q) return;
    try {
      const r: any = await q.getContextUsage({ detail: 'summary' });
      if (!r?.rawMaxTokens && !r?.maxTokens) return;
      this.usage = { ...this.usage, contextTokens: r.totalTokens, contextWindow: r.rawMaxTokens || r.maxTokens };
      this.sink.patchMeta({ usage: this.usage });
    } catch { /* older CLI */ }
  }

  private start() {
    this.input = new InputQueue();
    const mode = this.meta.mode as PermissionMode;
    this.bypassAllowed = mode === 'bypassPermissions';
    const append = teamPrompt(this.sink.team);
    this.startedPrompt = append;
    this.q = query({
      prompt: this.input,
      options: {
        cwd: this.meta.cwd,
        model: this.meta.model || undefined,
        effort: (this.meta.effort || undefined) as any,
        permissionMode: mode,
        allowDangerouslySkipPermissions: this.bypassAllowed || undefined,
        resume: this.meta.agentSessionId,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        systemPrompt: { type: 'preset', preset: 'claude_code', ...(append ? { append } : {}) },
        mcpServers: append ? { agentdeck: teamServer(this.sink.team) } : undefined,
        pathToClaudeCodeExecutable: this.bin,
        canUseTool: (toolName: string, input: Record<string, unknown>, opts: any) => this.canUseTool(toolName, input, opts),
        stderr: (d: string) => { if (/error/i.test(d)) console.error('[claude]', d.trim()); },
      } as any,
    });
    this.loop(this.q).catch(() => {});
  }

  private async loop(q: Query) {
    try {
      for await (const msg of q) this.onMessage(msg);
    } catch (e: any) {
      this.sink.emit({ kind: 'info', level: 'error', text: `Claude 프로세스 오류: ${e?.message ?? e}` });
    } finally {
      if (this.q === q) {
        this.q = null; this.input = null;
        this.cancelPending('세션 종료');
        if (this.running) {
          this.running = false;
          this.sink.emit({ kind: 'turn_end', status: this.interrupting ? 'interrupted' : 'failed' });
        }
        this.sink.setState('idle');
      }
    }
  }

  private beginTurn() {
    if (this.running) return;
    this.running = true;
    this.interrupting = false;
    this.turnStartedAt = Date.now();
    this.sink.emit({ kind: 'turn_start' });
    this.sink.setState('running');
  }

  private onMessage(msg: SDKMessage) {
    const m = msg as any;
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.meta.agentSessionId = m.session_id;
          this.apiBilled = !!m.apiKeySource && m.apiKeySource !== 'none';
          this.sink.patchMeta({
            agentSessionId: m.session_id, model: m.model, mode: m.permissionMode,
            slashCommands: (m.slash_commands ?? []).filter((c: string) => !(m.terminal_slash_commands ?? []).includes(c)),
          });
          this.refreshContext();
        } else if (m.subtype === 'compact_boundary') {
          this.sink.emit({ kind: 'info', text: `대화를 압축했습니다 (${m.compact_metadata?.pre_tokens ?? '?'} 토큰 → 요약)` });
          setTimeout(() => this.refreshContext(), 500);
        } else if (m.subtype === 'status') {
          if (m.status === 'compacting') this.sink.emit({ kind: 'info', text: '대화를 압축하는 중…' });
          else if (m.compact_result === 'failed') this.sink.emit({ kind: 'info', level: 'warn', text: `압축하지 못했습니다: ${m.compact_error ?? ''}`.trim() });
        } else if (m.subtype === 'api_retry') {
          this.sink.emit({ kind: 'info', level: 'warn', text: `API 재시도 중… ${m.error ?? ''}`.trim() });
        } else if (m.subtype === 'local_command_output') {
          this.sink.emit({ kind: 'info', text: String(m.content ?? m.output ?? '') });
        }
        break;
      case 'rate_limit_event':
        this.onRateLimit?.();
        break;
      case 'stream_event':
        this.beginTurn();
        this.tr.streamEvent(m.event, m.parent_tool_use_id);
        break;
      case 'assistant':
        this.beginTurn();
        if (m.error && !m.message?.content?.length) {
          this.sink.emit({ kind: 'info', level: 'error', text: `오류: ${m.error}` });
        }
        this.tr.assistant(m, m.parent_tool_use_id);
        break;
      case 'user':
        if (m.isReplay) break;
        this.tr.user(m);
        break;
      case 'result': {
        const usage = m.usage ?? {};
        const inTok = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
        const status = this.interrupting ? 'interrupted' : m.subtype === 'success' && !m.is_error ? 'completed' : 'failed';
        this.sink.emit({
          kind: 'turn_end', status,
          error: status === 'failed' ? (m.errors?.join('\n') || m.result || m.subtype) : undefined,
          durationMs: m.duration_ms ?? Date.now() - this.turnStartedAt,
          costUsd: this.apiBilled ? m.total_cost_usd : undefined, inputTokens: inTok, outputTokens: usage.output_tokens,
        });
        this.running = false;
        this.interrupting = false;
        this.usage = { ...this.usage, costUsd: this.apiBilled ? m.total_cost_usd : undefined, inputTokens: inTok, outputTokens: usage.output_tokens };
        this.sink.patchMeta({ usage: this.usage });
        this.sink.setState(this.pending.size ? 'waiting' : 'idle');
        this.refreshContext();
        break;
      }
    }
  }

  private canUseTool(toolName: string, input: Record<string, unknown>, opts: any): Promise<PermissionResult> {
    if (toolName.startsWith(TEAM_PREFIX)) return Promise.resolve({ behavior: 'allow', updatedInput: input });
    const reqId = randomUUID();
    const toolUseID: string = opts?.toolUseID ?? reqId;
    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(reqId, { resolve, toolName, input, suggestions: opts?.suggestions, toolUseID });
      opts?.signal?.addEventListener?.('abort', () => {
        if (this.pending.delete(reqId)) {
          this.sink.emit({ kind: 'permission_resolved', reqId, decision: 'cancelled' });
          this.sink.setState(this.pending.size ? 'waiting' : this.running ? 'running' : 'idle');
          resolve({ behavior: 'deny', message: 'Cancelled' });
        }
      });
      if (toolName === 'AskUserQuestion') {
        const questions: Question[] = ((input as any).questions ?? []).map((q: any, i: number) => ({
          id: q.question ?? String(i), header: q.header, question: q.question, multiSelect: !!q.multiSelect,
          options: (q.options ?? []).map((o: any) => ({ label: o.label, description: o.description })), allowOther: true,
        }));
        this.sink.emit({ kind: 'permission_request', reqId, type: 'question', title: 'Claude가 질문합니다', questions });
      } else if (toolName === 'ExitPlanMode') {
        this.sink.emit({
          kind: 'permission_request', reqId, type: 'plan', title: '계획을 승인할까요?',
          plan: String((input as any).plan ?? ''),
        });
      } else {
        const d = describeTool(toolName, input);
        this.sink.emit({
          kind: 'permission_request', reqId, type: 'tool',
          title: opts?.title ?? `${toolName} 실행을 허용할까요?`,
          tool: toolKindFromName(toolName), name: toolName, detail: d.title, input, diffs: d.diffs,
          canAllowSession: !!opts?.suggestions?.length,
        });
      }
      this.sink.setState('waiting');
    });
  }

  answer(reqId: string, ans: PermissionAnswer): boolean {
    const p = this.pending.get(reqId);
    if (!p) return false;
    this.pending.delete(reqId);
    let result: PermissionResult;
    if (p.toolName === 'AskUserQuestion') {
      if (ans.choice === 'deny') result = { behavior: 'deny', message: ans.message || 'User declined to answer.' };
      else {
        const answers: Record<string, string> = {};
        for (const [k, v] of Object.entries(ans.answers ?? {})) answers[k] = v.join(', ');
        result = { behavior: 'allow', updatedInput: { ...p.input, answers } };
      }
    } else if (p.toolName === 'ExitPlanMode') {
      if (ans.choice === 'deny') {
        result = { behavior: 'deny', message: ans.message ? `User wants changes to the plan: ${ans.message}` : 'User rejected the plan. Keep planning.' };
      } else {
        result = { behavior: 'allow', updatedInput: p.input };
        const next = (ans.nextMode || 'default') as PermissionMode;
        setTimeout(() => this.setMode(next).catch(() => {}), 0);
      }
    } else if (ans.choice === 'deny') {
      result = { behavior: 'deny', message: ans.message || 'The user denied this action.' };
    } else {
      result = { behavior: 'allow', updatedInput: p.input };
      if (ans.choice === 'allow_session' && p.suggestions?.length) result.updatedPermissions = p.suggestions;
    }
    this.sink.emit({ kind: 'permission_resolved', reqId, decision: ans.choice });
    this.sink.setState(this.pending.size ? 'waiting' : this.running ? 'running' : 'idle');
    p.resolve(result);
    return true;
  }

  private cancelPending(reason: string) {
    for (const [reqId, p] of this.pending) {
      this.sink.emit({ kind: 'permission_resolved', reqId, decision: 'cancelled' });
      p.resolve({ behavior: 'deny', message: reason });
    }
    this.pending.clear();
  }

  private restartAfterTurn = false;
  private startedPrompt: string | undefined;

  teamChanged() {
    // team tools and the team prompt are fixed when the CLI starts; pick up changes on the next message.
    // Restart only if they would differ: a restart with the same prompt is free, a different one re-reads the whole conversation.
    if (!this.q) return;
    if (teamPrompt(this.sink.team) === this.startedPrompt) return;
    if (this.running) this.restartAfterTurn = true; else this.stopQuery();
  }

  /** restart the CLI (e.g. after it was updated); waits for a running turn */
  reload() {
    if (!this.q) return;
    if (this.running) this.restartAfterTurn = true; else this.stopQuery();
  }

  private stopQuery() {
    const q = this.q;
    this.q = null;
    this.input?.end();
    this.input = null;
    try { q?.close(); } catch { /* ignore */ }
  }

  async send(text: string, images: Attachment[]) {
    if (this.restartAfterTurn && !this.running) { this.restartAfterTurn = false; this.stopQuery(); }
    if (!this.q) this.start();
    const content: any[] = images.map((a) => ({
      type: 'image', source: { type: 'base64', media_type: a.mime, data: readFileSync(a.path).toString('base64') },
    }));
    if (text) content.push({ type: 'text', text });
    this.beginTurn();
    // "/compact", "/context", skills…: the CLI recognizes them in a plain-text message
    const slash = !images.length && text.startsWith('/');
    this.input!.push({
      type: 'user', message: { role: 'user', content: slash ? text : content }, parent_tool_use_id: null, session_id: this.meta.agentSessionId ?? '',
    } as SDKUserMessage);
  }

  async interrupt() {
    if (!this.q) return;
    this.interrupting = true;
    this.cancelPending('Interrupted by user');
    try { await this.q.interrupt(); } catch (e: any) { console.error('[claude] interrupt failed', e?.message); }
  }

  async setMode(mode: string) {
    this.meta.mode = mode;
    if (this.q && mode === 'bypassPermissions' && !this.bypassAllowed) {
      // the CLI has to be restarted with the bypass flag; the conversation resumes from disk
      if (this.running) {
        this.sink.emit({ kind: 'info', text: 'Bypass 모드는 다음 메시지부터 적용됩니다' });
        this.restartAfterTurn = true;
      } else {
        this.stopQuery();
      }
      this.sink.patchMeta({ mode });
      return;
    }
    if (this.q) {
      try {
        const r: any = await this.q.setPermissionMode(mode as PermissionMode);
        this.sink.patchMeta({ mode: r?.mode ?? mode });
        return;
      } catch (e: any) {
        this.sink.emit({ kind: 'info', level: 'warn', text: `모드 변경 실패: ${e?.message ?? e}` });
      }
    }
    this.sink.patchMeta({ mode });
  }

  async setModel(model: string) {
    this.meta.model = model;
    if (this.q) await this.q.setModel(model || undefined).catch(() => {});
    this.sink.patchMeta({ model });
  }

  async setEffort(effort: string) {
    this.meta.effort = effort || undefined;
    if (this.q) {
      try { await this.q.applyFlagSettings({ effortLevel: (effort || null) as any }); } catch (e: any) {
        this.sink.emit({ kind: 'info', level: 'warn', text: `노력치를 바꾸지 못했습니다: ${e?.message ?? e}` });
        return;
      }
    }
    this.sink.patchMeta({ effort: effort || undefined });
  }

  /** the command list of the running CLI, if there is one */
  async liveCommands(): Promise<SlashCommand[] | null> {
    if (!this.q) return null;
    try { return toCommands(await this.q.supportedCommands()); } catch { return null; }
  }

  close() {
    this.cancelPending('Session closed');
    this.input?.end();
    try { this.q?.close(); } catch { /* ignore */ }
    this.q = null;
  }
}

export class ClaudeDriver implements AgentDriver {
  kind = 'claude' as const;
  private cachedModels: AgentInfo['models'] | null = null;
  private choice: BinChoice = { source: 'bundled' };
  private usageCache: { at: number; value: AgentUsage } | null = null;
  private usageInflight: Promise<AgentUsage> | null = null;
  private usageStale = false;
  /** per transcript: a translator that remembers tool calls across reads */
  private followers = new Map<string, ClaudeTranslator>();
  constructor(private configured?: string) {}

  /** pick the binary (again, e.g. after an update) */
  async refresh() {
    this.choice = await pickClaude(this.configured);
    console.log(`[claude] ${this.choice.source === 'bundled' ? 'SDK에 포함된' : this.choice.bin} claude ${this.choice.version ?? ''}`.trim());
  }

  private get bin() { return this.choice.bin; }

  async info(): Promise<AgentInfo> {
    if (this.bin && !existsSync(this.bin)) {
      return {
        agent: 'claude', available: false, error: this.choice.source === 'missing' ? 'claude가 없습니다 · 설정 → 업데이트에서 설치' : 'claude CLI를 찾을 수 없습니다',
        models: FALLBACK_MODELS, efforts: EFFORTS, modes: MODES, defaultMode: 'default',
      };
    }
    return {
      agent: 'claude', available: true, version: this.choice.version,
      models: this.cachedModels ?? FALLBACK_MODELS, efforts: EFFORTS,
      modes: MODES, defaultMode: 'default',
    };
  }

  create(meta: SessionMeta, sink: AgentSink): AgentRuntime {
    return new ClaudeRuntime(meta, sink, this.bin, () => { this.usageStale = true; });
  }

  async listExisting(cwd?: string): Promise<ExistingSession[]> {
    const list = await listSessions({ dir: cwd, limit: 60 });
    return list.map((s) => ({
      agent: 'claude' as const, id: s.sessionId, title: s.customTitle || s.summary || s.firstPrompt || s.sessionId,
      cwd: s.cwd, updatedAt: s.lastModified, gitBranch: s.gitBranch,
    }));
  }

  async loadHistory(id: string, cwd?: string): Promise<EventBody[]> {
    const out: EventBody[] = [];
    const tr = new ClaudeTranslator((b) => out.push(b));
    const msgs = await getSessionMessages(id, { dir: cwd } as any);
    for (const m of msgs as any[]) {
      if (m.type === 'assistant') tr.assistant(m, m.parent_tool_use_id);
      else if (m.type === 'user') {
        const c = m.message?.content;
        const hasToolResult = Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result');
        if (hasToolResult) tr.user(m);
        else if (!m.parent_tool_use_id) {
          const t = textOf(c);
          if (t && !t.startsWith('<')) out.push({ kind: 'user_message', text: t });
        }
      }
    }
    return out;
  }

  // ---------- following a transcript written by a terminal session ----------

  async transcriptPath(id: string, cwd: string): Promise<string | null> {
    const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
    const guess = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
    if (existsSync(guess)) return guess;
    try {
      for (const d of readdirSync(root)) {
        const p = join(root, d, `${id}.jsonl`);
        if (existsSync(p)) return p;
      }
    } catch { /* no projects dir */ }
    return null;
  }

  async readTranscript(id: string, cwd: string, cursor?: string): Promise<{ events: EventBody[]; cursor: string }> {
    const path = await this.transcriptPath(id, cwd);
    if (!path) throw new Error('transcript not found');
    const size = (await stat(path)).size;
    const from = cursor === undefined ? size : Number(cursor);
    // the file was replaced or truncated: start following from its end
    if (!Number.isFinite(from) || from > size) return { events: [], cursor: String(size) };
    if (from === size) return { events: [], cursor: String(size) };
    const fh = await open(path, 'r');
    let buf: Buffer;
    try {
      buf = Buffer.alloc(Math.min(size - from, 64 * 1024 * 1024));
      await fh.read(buf, 0, buf.length, from);
    } finally { await fh.close(); }
    // only whole lines; a line still being written is read next time
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return { events: [], cursor: String(from) };
    const out: EventBody[] = [];
    let tr = this.followers.get(id);
    if (!tr) { tr = new ClaudeTranslator(() => {}); this.followers.set(id, tr); }
    const sink = (b: EventBody) => out.push(b);
    tr.emit = sink;
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.isSidechain || e.isMeta || e.isCompactSummary) continue;
      if (e.type === 'assistant' && e.message) {
        tr.assistant(e, null);
      } else if (e.type === 'user' && e.message) {
        const c = e.message.content;
        if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) {
          tr.user({ ...e, tool_use_result: e.toolUseResult });
        } else {
          const t = textOf(c);
          if (t && !t.startsWith('<')) out.push({ kind: 'user_message', text: t });
        }
      }
    }
    return { events: out, cursor: String(from + end + 1) };
  }

  // ---------- "/" commands ----------
  private commandCache = new Map<string, { at: number; list: Promise<SlashCommand[]> }>();

  /** commands for a folder (skills and custom commands depend on it); asks a short-lived CLI, sends no prompt */
  async commands(meta: SessionMeta): Promise<SlashCommand[]> {
    const hit = this.commandCache.get(meta.cwd);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.list;
    const list = this.probeCommands(meta.cwd);
    this.commandCache.set(meta.cwd, { at: Date.now(), list });
    list.catch(() => this.commandCache.delete(meta.cwd));
    return list;
  }

  private async probeCommands(cwd: string): Promise<SlashCommand[]> {
    const input = new InputQueue();
    let q: Query | null = null;
    try {
      q = query({
        prompt: input,
        options: { cwd, settingSources: ['user', 'project', 'local'], persistSession: false, pathToClaudeCodeExecutable: this.bin } as any,
      });
      let timer: NodeJS.Timeout | undefined;
      const list: any = await Promise.race([
        q.supportedCommands(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('명령 목록을 가져오지 못했습니다')), 30_000); }),
      ]).finally(() => clearTimeout(timer));
      return toCommands(list);
    } finally {
      input.end();
      try { q?.close(); } catch { /* ignore */ }
    }
  }

  // ---------- account ----------
  private accountCache: { at: number; value: AccountState } | null = null;
  private loginProc: ChildProcessWithoutNullStreams | null = null;
  private loginFlow: LoginFlow | null = null;
  private loginOut = '';
  /** called after signing in or out, so running CLIs pick up the new login */
  onAuthChange?: () => void;

  /** the claude executable for `claude auth` / `claude mcp` */
  cliPath(): string | null { return this.authExe; }

  private get authExe(): string | null {
    const b = this.bin ?? bundledClaudeExe();
    return b && existsSync(b) ? b : null;
  }

  private authChanged() {
    this.accountCache = null;
    this.usageCache = null;
    this.onAuthChange?.();
  }

  async account(): Promise<AccountState> {
    const login = this.loginFlow ?? undefined;
    if (this.accountCache && Date.now() - this.accountCache.at < 60_000) return { ...this.accountCache.value, login };
    const exe = this.authExe;
    if (!exe) return { agent: 'claude', loggedIn: null, error: 'claude CLI가 없습니다', login };
    const r = await run(exe, ['auth', 'status', '--json'], { timeout: 15000 });
    let st: any = null;
    try { st = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* not JSON */ }
    if (!st) return { agent: 'claude', loggedIn: null, error: r.out.slice(0, 200) || '로그인 상태를 확인하지 못했습니다', login };
    const value: AccountState = { agent: 'claude', loggedIn: !!st.loggedIn, method: authMethodLabel(st), email: st.email, org: st.orgName, plan: st.subscriptionType };
    if (st.loggedIn) {
      const info = await this.accountInfo().catch(() => null);
      if (info) { value.email = info.email ?? value.email; value.org = info.organization ?? value.org; value.plan = info.subscriptionType ?? value.plan; }
    }
    this.accountCache = { at: Date.now(), value };
    return { ...value, login };
  }

  // ---------- MCP servers: live state and OAuth sign-in ----------

  /** a CLI with no prompt: it connects the configured MCP servers but sends nothing to the model */
  private idleQuery() {
    const input = new InputQueue();
    const q = query({ prompt: input, options: { cwd: homedir(), persistSession: false, pathToClaudeCodeExecutable: this.bin } as any }) as Query & Record<string, any>;
    return { q, close: () => { input.end(); try { q.close(); } catch { /* ignore */ } } };
  }

  /** each MCP server's state, waiting a little for the ones still connecting */
  async mcpStatus(): Promise<McpLive[]> {
    const { q, close } = this.idleQuery();
    try {
      const until = Date.now() + 15_000;
      let list: any[] = [];
      for (;;) {
        list = await withTimeout(q.mcpServerStatus(), 30_000, 'MCP 상태를 확인하지 못했습니다');
        if (!list.some((x) => x.status === 'pending') || Date.now() > until) break;
        await new Promise((r) => setTimeout(r, 800));
      }
      return list.map((x) => ({
        name: x.name, status: x.status, error: x.error, source: x.source ?? x.scope,
        url: x.config?.url, tools: Array.isArray(x.tools) ? x.tools.length : undefined,
      }));
    } finally { close(); }
  }

  /**
   * Start signing an MCP server in. The CLI waits for the browser on a localhost port of this machine;
   * from another device that page does not load, so the address it ends on can be handed in with submit().
   */
  async mcpAuthStart(name: string) {
    const h = this.idleQuery();
    try {
      const r: any = await withTimeout(h.q.mcpAuthenticate(name), 60_000, '로그인 주소를 받지 못했습니다');
      return {
        url: (r?.authUrl as string | undefined) ?? '',
        needsUser: r?.requiresUserAction !== false && !!r?.authUrl,
        callbackPort: typeof r?.callbackPort === 'number' ? r.callbackPort : undefined,
        submit: async (callbackUrl: string) => {
          await withTimeout(h.q.mcpSubmitOAuthCallbackUrl(name, callbackUrl), 60_000, '인증을 마치지 못했습니다');
          // pick the new token up now rather than on the next session
          await withTimeout(h.q.reconnectMcpServer(name), 30_000, '').catch(() => { /* the sign-in itself worked */ });
        },
        connected: async () => ((await h.q.mcpServerStatus()) as any[]).some((x) => x.name === name && x.status === 'connected'),
        close: h.close,
      };
    } catch (e) { h.close(); throw e; }
  }

  async mcpClearAuth(name: string) {
    const { q, close } = this.idleQuery();
    try { await withTimeout(q.mcpClearAuth(name), 30_000, '인증을 지우지 못했습니다'); } finally { close(); }
  }

  /** email, organization and plan from a short-lived CLI; no prompt is sent */
  private async accountInfo(): Promise<any> {
    const input = new InputQueue();
    let q: Query | null = null;
    try {
      q = query({ prompt: input, options: { cwd: homedir(), settingSources: [], persistSession: false, pathToClaudeCodeExecutable: this.bin } as any });
      let timer: NodeJS.Timeout | undefined;
      return await Promise.race([
        q.accountInfo(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 30_000); }),
      ]).finally(() => clearTimeout(timer));
    } finally {
      input.end();
      try { q?.close(); } catch { /* ignore */ }
    }
  }

  /** `claude auth login` prints a URL and waits for the code the page shows (works without a terminal) */
  async login(): Promise<LoginFlow> {
    this.cancelLogin();
    const exe = this.authExe;
    if (!exe) throw new Error('claude CLI가 없습니다');
    const proc = spawn(exe, ['auth', 'login', '--claudeai'], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    this.loginProc = proc;
    this.loginOut = '';
    const flow: LoginFlow = { url: '', needsCode: true, startedAt: Date.now() };
    const onData = (d: Buffer) => { this.loginOut += stripAnsi(String(d)); };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => { flow.done = true; flow.error = e.message; });
    proc.on('exit', (code) => {
      if (this.loginProc === proc) this.loginProc = null;
      flow.done = true;
      if (code === 0) { this.authChanged(); return; }
      flow.error ??= lastLines(this.loginOut) || `로그인 실패 (code ${code})`;
    });
    for (let i = 0; i < 150 && !flow.done; i++) {
      const m = this.loginOut.match(/https:\/\/\S+/);
      if (m) { flow.url = m[0]; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!flow.url) {
      try { proc.kill(); } catch { /* ignore */ }
      throw new Error(flow.error || lastLines(this.loginOut) || '로그인 주소를 받지 못했습니다');
    }
    this.loginFlow = flow;
    return flow;
  }

  async loginCode(code: string): Promise<void> {
    const proc = this.loginProc, flow = this.loginFlow;
    if (!proc || !flow || flow.done) throw new Error('진행 중인 로그인이 없습니다. 다시 시작해 주세요');
    const before = this.loginOut.length;
    flow.error = undefined;
    proc.stdin.write(code.trim() + '\n');
    // wait for the CLI to finish, or to complain about the code
    for (let i = 0; i < 300 && !flow.done; i++) {
      const added = this.loginOut.slice(before);
      if (/doesn.t look|invalid|expired|error|failed/i.test(added)) { flow.error = lastLines(added); return; }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (flow.error) throw new Error(flow.error);
  }

  cancelLogin() {
    try { this.loginProc?.kill(); } catch { /* ignore */ }
    this.loginProc = null;
    this.loginFlow = null;
  }

  async logout(): Promise<void> {
    const exe = this.authExe;
    if (!exe) throw new Error('claude CLI가 없습니다');
    const r = await run(exe, ['auth', 'logout'], { timeout: 20000 });
    this.authChanged();
    if (r.code !== 0) throw new Error(r.out || '로그아웃하지 못했습니다');
  }

  // ---------- plan usage ----------

  async usage(): Promise<AgentUsage> {
    const fresh = this.usageCache && Date.now() - this.usageCache.at < (this.usageStale ? 30_000 : 180_000);
    if (fresh) return this.usageCache!.value;
    if (!this.usageInflight) {
      this.usageInflight = this.fetchUsage()
        .then((value) => { this.usageCache = { at: Date.now(), value }; this.usageStale = false; return value; })
        .finally(() => { this.usageInflight = null; });
    }
    return this.usageInflight;
  }

  /** ask a short-lived CLI for the /usage numbers; no prompt is sent, so no tokens are used */
  private async fetchUsage(): Promise<AgentUsage> {
    const base: AgentUsage = { agent: 'claude', windows: [], updatedAt: Date.now() };
    const input = new InputQueue();
    let q: Query | null = null;
    try {
      q = query({
        prompt: input,
        options: { cwd: homedir(), settingSources: [], persistSession: false, pathToClaudeCodeExecutable: this.bin } as any,
      });
      let timer: NodeJS.Timeout | undefined;
      const r: any = await Promise.race([
        (q as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('사용량 조회 시간 초과')), 40_000); }),
      ]).finally(() => clearTimeout(timer));
      if (!r?.rate_limits_available || !r.rate_limits) {
        return { ...base, plan: r?.subscription_type ?? undefined, error: 'claude.ai 요금제로 로그인한 경우에만 표시됩니다' };
      }
      const rl = r.rate_limits;
      const win = (label: string, w: any): UsageWindow | null => w ? {
        label, usedPercent: w.utilization_precise ?? w.utilization ?? null, resetsAt: w.resets_at ? Date.parse(w.resets_at) : null,
      } : null;
      const windows = [
        win('5시간', rl.five_hour), win('주간', rl.seven_day),
        win('주간 · Opus', rl.seven_day_opus), win('주간 · Sonnet', rl.seven_day_sonnet),
        ...(rl.model_scoped ?? []).map((m: any) => win(`주간 · ${m.display_name}`, m)),
      ].filter((w): w is UsageWindow => !!w && w.usedPercent != null);
      return { ...base, plan: r.subscription_type ?? undefined, windows };
    } catch (e: any) {
      return { ...base, error: String(e?.message ?? e) };
    } finally {
      input.end();
      try { q?.close(); } catch { /* ignore */ }
    }
  }

  // ---------- versions ----------

  async version(): Promise<VersionInfo> {
    const latest = await npmLatest('@anthropic-ai/claude-code');
    const c = this.choice;
    const own = c.source === 'system';
    return {
      current: c.source === 'missing' ? '설치 안 됨' : c.version ?? '?', latest,
      source: c.source === 'bundled' ? 'AgentDeck에 포함' : c.source === 'managed' ? 'AgentDeck이 업데이트한 사본' : c.source === 'missing' ? undefined : c.bin,
      canUpdate: c.source !== 'config' && (own || !!npmBin()),
      note: c.source === 'config' ? 'config.json의 claudeBin을 쓰는 중'
        : own ? 'claude update로 업데이트합니다. 새 세션부터 적용됩니다'
        : npmBin() ? `${c.source === 'missing' ? '설치하면' : '업데이트하면'} 최신 claude를 AgentDeck 폴더(~/.agentdeck/tools)에 받아 씁니다`
        : '서버에 npm(Node.js)이 없어 여기서 업데이트할 수 없습니다',
    };
  }

  async update(): Promise<string> {
    if (this.choice.source === 'config') throw new Error('config.json의 claudeBin을 쓰는 중입니다');
    let out: string;
    if (this.choice.source === 'system' && this.bin) {
      const r = await run(this.bin, ['update'], { timeout: 5 * 60_000 });
      if (r.code !== 0) { await this.refresh(); throw new Error(r.out || 'claude update 실패'); }
      out = r.out;
    } else {
      out = await installManaged('claude');
    }
    await this.refresh();
    return out;
  }

  restart() { this.refresh().catch(() => {}); }

  shutdown() {}
}

function stripAnsi(s: string) { return s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r/g, '\n'); }
function lastLines(s: string, n = 3) { return s.split('\n').map((l) => l.trim()).filter(Boolean).slice(-n).join('\n').slice(0, 400); }
function authMethodLabel(st: any): string | undefined {
  const m = String(st.authMethod ?? '');
  if (st.apiProvider && st.apiProvider !== 'firstParty') return st.apiProvider;
  if (/api.?key/i.test(m)) return 'API 키';
  if (m === 'oauth_token') return '토큰 (환경 변수)';
  if (/console/i.test(m)) return 'Anthropic Console';
  return m ? 'claude.ai' : undefined;
}
