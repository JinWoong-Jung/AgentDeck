import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  query, listSessions, getSessionMessages, createSdkMcpServer, tool,
  type Query, type SDKMessage, type SDKUserMessage, type PermissionMode, type PermissionResult, type PermissionUpdate,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentInfo, EventBody, ExistingSession, FileDiff, SessionMeta, Question } from '../../../shared/types.js';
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

  constructor(private emit: (b: EventBody) => void) {}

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
  const status = tool('team_status', '이 AgentDeck 팀의 리더와 서브에이전트 목록, 각자의 역할·작업·현재 상태를 봅니다.', {}, async () => {
    const lines = team.members().map((m) =>
      `- ${m.name} (${m.agent === 'claude' ? 'Claude Code' : 'Codex'}${m.isLead ? ', 리더' : ''}) · 상태: ${m.state}${m.pending ? ` · 사용자 승인 대기 ${m.pending}건` : ''}`
      + (m.role ? `\n  역할: ${m.role}` : '') + (m.task ? `\n  작업: ${m.task.slice(0, 400)}` : ''));
    return text(lines.join('\n') || '팀이 없습니다.');
  });
  const delegate = tool('delegate',
    '서브에이전트에게 작업을 보냅니다. 서브에이전트는 별도 세션(자기 컨텍스트, 자기 폴더)에서 일합니다. '
    + 'wait=true면 그 작업이 끝날 때까지 기다렸다가 결과를 돌려받고(최대 10분), false면 바로 돌아오고 끝나면 결과가 새 메시지로 보고됩니다. '
    + '여러 서브에이전트에게 동시에 맡길 때는 wait=false로 보내세요.',
    { agent: z.string().describe('서브에이전트 이름 (team_status에 나온 이름)'), message: z.string().describe('맡길 작업. 필요한 맥락을 모두 담아 주세요.'), wait: z.boolean().optional() },
    async (a) => {
      try { return text(await team.delegate(a.agent, a.message, !!a.wait)); } catch (e: any) { return { ...text(String(e?.message ?? e)), isError: true }; }
    });
  const read = tool('read_result', '팀원의 가장 최근 작업 결과(마지막 답변)를 읽습니다.', { agent: z.string() }, async (a) => {
    try { return text(team.lastReply(a.agent) || '(아직 답변이 없습니다)'); } catch (e: any) { return { ...text(String(e?.message ?? e)), isError: true }; }
  });
  const report = tool('report_to_lead', '리더 에이전트에게 진행 상황이나 질문을 보냅니다. (서브에이전트용)', { message: z.string() }, async (a) => {
    try { return text(await team.report(a.message)); } catch (e: any) { return { ...text(String(e?.message ?? e)), isError: true }; }
  });
  return createSdkMcpServer({ name: 'agentdeck', version: '0.1.0', tools: [status, delegate, read, report] });
}

function teamPrompt(team: TeamApi): string | undefined {
  const me = team.self();
  if (!me) return undefined;
  if (me.isLead) {
    return `# AgentDeck 팀\n당신은 AgentDeck 팀의 리더 '${me.name}'입니다. 서브에이전트들이 각자 별도 세션에서 일합니다. `
      + `agentdeck 도구(team_status, delegate, read_result)로 팀원 상태를 보고 작업을 맡기세요. 각 서브에이전트의 역할에 맞는 일을 맡기고, 받은 결과를 종합하세요. `
      + `"[이름 보고 · …]"로 시작하는 메시지는 서브에이전트가 보낸 결과입니다.`;
  }
  return `# AgentDeck 팀\n당신은 리더 '${me.leadName}' 아래의 서브에이전트 '${me.name}'입니다.`
    + (me.role ? ` 역할: ${me.role}.` : '') + (me.task ? `\n맡은 작업: ${me.task}` : '')
    + `\n리더가 보낸 메시지에는 출처가 표시됩니다. 작업을 마치면 결과를 분명하게 정리해 답하세요(자동으로 리더에게 전달됩니다). 리더에게 따로 알릴 것이 있으면 report_to_lead를 쓰세요.`;
}

class ClaudeRuntime implements AgentRuntime {
  private q: Query | null = null;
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

  constructor(private meta: SessionMeta, private sink: AgentSink, private bin?: string) {
    this.tr = new ClaudeTranslator((b) => this.sink.emit(b));
  }

  private start() {
    this.input = new InputQueue();
    const mode = this.meta.mode as PermissionMode;
    this.bypassAllowed = mode === 'bypassPermissions';
    const append = teamPrompt(this.sink.team);
    this.q = query({
      prompt: this.input,
      options: {
        cwd: this.meta.cwd,
        model: this.meta.model || undefined,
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
        } else if (m.subtype === 'compact_boundary') {
          this.sink.emit({ kind: 'info', text: `대화를 압축했습니다 (${m.compact_metadata?.pre_tokens ?? '?'} 토큰 → 요약)` });
        } else if (m.subtype === 'api_retry') {
          this.sink.emit({ kind: 'info', level: 'warn', text: `API 재시도 중… ${m.error ?? ''}`.trim() });
        } else if (m.subtype === 'local_command_output') {
          this.sink.emit({ kind: 'info', text: String(m.content ?? m.output ?? '') });
        }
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
        this.sink.patchMeta({ usage: { costUsd: this.apiBilled ? m.total_cost_usd : undefined, inputTokens: inTok, outputTokens: usage.output_tokens } });
        this.sink.setState(this.pending.size ? 'waiting' : 'idle');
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

  teamChanged() {
    // team tools and the team prompt are fixed when the CLI starts; pick up changes on the next message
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
    this.input!.push({
      type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.meta.agentSessionId ?? '',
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
  constructor(private bin?: string) {}

  async info(): Promise<AgentInfo> {
    if (this.bin && !existsSync(this.bin)) {
      return {
        agent: 'claude', available: false, error: 'claude CLI를 찾을 수 없습니다 (npm i -g @anthropic-ai/claude-code)',
        models: FALLBACK_MODELS, modes: MODES, defaultMode: 'default',
      };
    }
    return {
      agent: 'claude', available: true,
      models: this.cachedModels ?? FALLBACK_MODELS,
      modes: MODES, defaultMode: 'default',
    };
  }

  create(meta: SessionMeta, sink: AgentSink): AgentRuntime {
    return new ClaudeRuntime(meta, sink, this.bin);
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

  shutdown() {}
}
