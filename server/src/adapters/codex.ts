import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import type { AccountState, AppEntry, LoginFlow, AgentInfo, McpLive, AgentUsage, EventBody, ExistingSession, FileDiff, Question, SessionMeta, SlashCommand, UsageWindow, VersionInfo } from '../../../shared/types.js';
import { type BinChoice, bundledCodexBin, installManaged, isNpmGlobal, npmBin, npmLatest, pickCodex, run, withTimeout } from '../bins.js';
import { type AgentDriver, type AgentRuntime, type AgentSink, type Attachment, type PermissionAnswer, truncate } from './base.js';

/** what Codex's own "/" commands become here (the app-server has no command runner; each is mapped) */
const CODEX_COMMANDS: SlashCommand[] = [
  { name: 'compact', description: '대화를 요약해 컨텍스트를 비웁니다' },
  { name: 'review', description: '코드 리뷰: 커밋 안 된 변경 (base <브랜치>, commit <sha>, 또는 검토 지시를 붙일 수 있음)', hint: '[base <branch> | commit <sha> | 지시]' },
  { name: 'diff', description: '작업 폴더의 git diff를 보여 줍니다' },
  { name: 'status', description: '모델, 모드, 폴더, 컨텍스트 사용량' },
  { name: 'model', description: '모델 바꾸기', hint: '<model>' },
  { name: 'init', description: 'AGENTS.md를 만들어 달라고 요청합니다' },
  { name: 'rename', description: '세션 이름 바꾸기', hint: '<이름>' },
];

const INIT_PROMPT = 'Generate a file named AGENTS.md that serves as a contributor guide for this repository. '
  + 'Look at the project structure, build/test commands, coding style and conventions, and write concise, specific guidance '
  + '(project structure, build and test commands, style, testing, commit and PR guidelines). Keep it short and accurate.';

// Codex's reasoning levels, used when a model does not list its own
const EFFORT_LABELS: Record<string, string> = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high' };
const effortLabel = (e: string) => EFFORT_LABELS[e] ?? e;
const effortText = (e: string) => CODEX_EFFORTS.find((x) => x.id === e)?.description ?? (e === 'minimal' ? '거의 생각하지 않고 바로 답합니다' : e === 'none' ? '추론 없이 답합니다' : undefined);
const CODEX_EFFORTS = [
  { id: 'low', label: 'Low', description: '빠르고 가볍게' },
  { id: 'medium', label: 'Medium', description: '속도와 품질의 균형' },
  { id: 'high', label: 'High', description: '깊게 생각합니다' },
  { id: 'xhigh', label: 'Extra high', description: '가장 깊게. 지원하는 모델만' },
];

const MODES: AgentInfo['modes'] = [
  { id: 'read-only', label: 'Read only', description: '읽기만 합니다. 수정·실행은 매번 묻습니다' },
  { id: 'auto', label: 'Auto', description: '작업 폴더 안에서는 자동, 밖으로 나가거나 네트워크가 필요하면 묻습니다' },
  { id: 'ask', label: 'Ask', description: '안전한 읽기 명령 외에는 매번 묻습니다' },
  { id: 'full-access', label: 'Full access', description: '샌드박스 없이 묻지 않고 실행합니다 (주의)' },
];

type Json = any;

function modeToPolicy(mode: string, cwd: string): { approvalPolicy: string; sandbox: string; sandboxPolicy: Json } {
  switch (mode) {
    case 'read-only':
      return { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
    case 'ask':
      return {
        approvalPolicy: 'untrusted', sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      };
    case 'full-access':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
    case 'auto':
    default:
      return {
        approvalPolicy: 'on-request', sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      };
  }
}

interface Handler {
  onNotification(method: string, params: Json): void;
  onRequest(id: number | string, method: string, params: Json): void;
  onDisconnect(): void;
}

/** A single `codex app-server` child process speaking JSON-RPC over stdio. */
let bwrapNoted = false;

class CodexServer {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private waiting = new Map<number | string, { resolve: (v: Json) => void; reject: (e: Error) => void; method: string }>();
  private ready: Promise<void> | null = null;
  generation = 0;
  version = '';
  lastError = '';
  /** threadId -> runtime */
  handlers = new Map<string, Handler>();
  /** notifications that belong to no thread (e.g. account/login/completed) */
  onGlobal?: (method: string, params: Json) => void;

  constructor(public bin: string) {}

  ensure(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.boot().catch((e) => { this.ready = null; this.lastError = String(e?.message ?? e); throw e; });
    return this.ready;
  }

  private async boot() {
    const isJs = this.bin.endsWith('.js');
    const cmd = isJs ? process.execPath : this.bin;
    const args = isJs ? [this.bin, 'app-server'] : ['app-server'];
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    this.proc = proc;
    this.generation++;
    const gen = this.generation;
    proc.stderr.on('data', (d) => {
      const s = String(d).trim();
      if (!s) return;
      // not a real error: codex falls back to its bundled bubblewrap sandbox
      if (/bubblewrap/i.test(s) && /bundled/i.test(s)) {
        if (!bwrapNoted) { bwrapNoted = true; console.log('[codex] 시스템 bubblewrap이 없어 Codex 내장 샌드박스를 씁니다 (정상 동작)'); }
        return;
      }
      if (/error|panic/i.test(s)) console.error('[codex]', s.slice(0, 500));
    });
    const gone = (why: string) => {
      if (this.proc !== proc) return;
      this.proc = null; this.ready = null;
      for (const [, w] of this.waiting) w.reject(new Error(why));
      this.waiting.clear();
      for (const h of this.handlers.values()) h.onDisconnect();
    };
    proc.on('exit', (code, sig) => {
      console.error(`[codex] app-server exited (code=${code} signal=${sig})`);
      gone('codex app-server exited');
    });
    // a missing binary emits 'error' and never 'exit'
    proc.on('error', (e: NodeJS.ErrnoException) => {
      this.lastError = e.code === 'ENOENT' ? 'codex CLI를 찾을 수 없습니다 (npm i -g @openai/codex)' : e.message;
      gone(this.lastError);
    });
    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => { if (gen === this.generation) this.onLine(line); });

    const init = await withTimeout(this.request('initialize', {
      clientInfo: { name: 'agentdeck', title: 'AgentDeck', version: '0.1.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    }), 30000, 'codex app-server did not start').catch((e) => { if (this.proc === proc) proc.kill(); throw e; });
    this.version = String(init?.userAgent ?? '').match(/\/([\d.]+)/)?.[1] ?? '';
    this.notify('initialized', undefined);
  }

  private write(obj: Json) {
    if (!this.proc) throw new Error('codex app-server is not running');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, method });
      try { this.write(params === undefined ? { id, method } : { id, method, params }); }
      catch (e) { this.waiting.delete(id); reject(e as Error); }
    });
  }

  async call(method: string, params: Json): Promise<Json> {
    await this.ensure();
    return this.request(method, params);
  }

  notify(method: string, params: Json) {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: number | string, result: Json) {
    try { this.write({ id, result }); } catch { /* process gone */ }
  }

  respondError(id: number | string, message: string) {
    try { this.write({ id, error: { code: -32601, message } }); } catch { /* ignore */ }
  }

  private onLine(line: string) {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && msg.method === undefined) {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(`${w.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
      else w.resolve(msg.result);
      return;
    }
    const threadId: string | undefined = msg.params?.threadId ?? msg.params?.thread?.id ?? msg.params?.conversationId;
    const h = threadId ? this.handlers.get(threadId) : undefined;
    if (msg.id !== undefined) {
      if (h) h.onRequest(msg.id, msg.method, msg.params);
      else this.respondError(msg.id, `agentdeck: no handler for ${msg.method}`);
    } else if (h) {
      h.onNotification(msg.method, msg.params);
    } else {
      this.onGlobal?.(msg.method, msg.params);
    }
  }

  stop() {
    try { this.proc?.kill(); } catch { /* ignore */ }
  }
}

function windowLabel(mins: number | null | undefined, fallback: string): string {
  if (!mins) return fallback;
  if (mins >= 10080 - 60 && mins <= 10080 + 60) return '주간';
  if (mins < 60 * 24) return `${Math.round(mins / 60)}시간`;
  return `${Math.round(mins / 1440)}일`;
}

function changesToDiffs(changes: any[] | undefined): FileDiff[] {
  return (changes ?? []).map((c: any) => ({
    path: c.path, kind: c.kind?.type === 'add' ? 'add' : c.kind?.type === 'delete' ? 'delete' : 'update', diff: c.diff ?? '',
  }));
}

/** Codex ThreadItem -> AgentDeck events. Shared by live runtime and history import. */
class CodexTranslator {
  constructor(private emit: (b: EventBody) => void) {}

  started(item: any) {
    switch (item.type) {
      case 'commandExecution':
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'bash', name: 'shell', title: item.command, input: { command: item.command, cwd: item.cwd } });
        break;
      case 'fileChange': {
        const diffs = changesToDiffs(item.changes);
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'edit', name: 'apply_patch', title: diffs.map((d) => d.path).join(', '), diffs });
        break;
      }
      case 'mcpToolCall':
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'mcp', name: `${item.server}.${item.tool}`, title: truncate(JSON.stringify(item.arguments ?? {}), 200) ?? '', input: item.arguments });
        break;
      case 'dynamicToolCall':
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'other', name: item.tool, title: truncate(JSON.stringify(item.arguments ?? {}), 200) ?? '', input: item.arguments });
        break;
      case 'webSearch':
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'web', name: 'web_search', title: item.query ?? item.action?.query ?? '' });
        break;
      case 'imageView':
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'read', name: 'view_image', title: item.path });
        break;
      case 'collabAgentToolCall':
        this.emit({ kind: 'tool_start', itemId: item.id, tool: 'task', name: String(item.tool), title: item.prompt ? truncate(item.prompt, 200)! : String(item.tool) });
        break;
      case 'enteredReviewMode':
        this.emit({ kind: 'info', text: `코드 리뷰를 시작합니다${item.review ? `: ${item.review}` : ''}` });
        break;
    }
  }

  completed(item: any) {
    switch (item.type) {
      case 'agentMessage':
        if (item.text) this.emit({ kind: 'assistant_message', itemId: item.id, text: item.text });
        break;
      case 'plan':
        if (item.text) this.emit({ kind: 'assistant_message', itemId: item.id, text: item.text });
        break;
      case 'reasoning': {
        const text = [...(item.summary ?? [])].join('\n\n') || [...(item.content ?? [])].join('\n\n');
        if (text) this.emit({ kind: 'reasoning', itemId: item.id, text });
        break;
      }
      case 'commandExecution':
        this.emit({
          kind: 'tool_end', itemId: item.id, ok: item.status === 'completed' && (item.exitCode ?? 0) === 0,
          output: truncate(item.aggregatedOutput ?? ''), exitCode: item.exitCode, durationMs: item.durationMs,
        });
        break;
      case 'fileChange':
        this.emit({ kind: 'tool_end', itemId: item.id, ok: item.status === 'completed', diffs: changesToDiffs(item.changes) });
        break;
      case 'mcpToolCall': {
        const out = item.error ? item.error.message ?? JSON.stringify(item.error)
          : (item.result?.content ?? []).map((c: any) => c.text ?? '').join('\n') || JSON.stringify(item.result ?? '');
        this.emit({ kind: 'tool_end', itemId: item.id, ok: !item.error, output: truncate(out), durationMs: item.durationMs });
        break;
      }
      case 'dynamicToolCall':
        this.emit({ kind: 'tool_end', itemId: item.id, ok: item.success !== false, output: truncate((item.contentItems ?? []).map((c: any) => c.text ?? '').join('\n')) });
        break;
      case 'webSearch': case 'imageView': case 'collabAgentToolCall':
        this.emit({ kind: 'tool_end', itemId: item.id, ok: true });
        break;
      case 'contextCompaction':
        this.emit({ kind: 'info', text: '대화를 압축했습니다' });
        break;
      case 'exitedReviewMode':
        if (item.review) this.emit({ kind: 'assistant_message', itemId: item.id, text: item.review });
        break;
    }
  }
}

interface PendingReq { rpcId: number | string; method: string; params: any }

class CodexRuntime implements AgentRuntime, Handler {
  private threadId: string | undefined;
  private gen = -1;
  private activeTurn: string | null = null;
  private turnStartedAt = 0;
  private pending = new Map<string, PendingReq>();
  private fileChanges = new Map<string, FileDiff[]>();
  private lastUsage: any = null;
  private tr: CodexTranslator;
  private closed = false;

  constructor(private server: CodexServer, private meta: SessionMeta, private sink: AgentSink) {
    this.threadId = meta.agentSessionId;
    this.tr = new CodexTranslator((b) => this.sink.emit(b));
  }

  private async ensureThread() {
    await this.server.ensure();
    if (this.threadId && this.gen === this.server.generation) return;
    const pol = modeToPolicy(this.meta.mode, this.meta.cwd);
    if (!this.threadId) {
      const r = await this.server.request('thread/start', {
        cwd: this.meta.cwd, model: this.meta.model || null, approvalPolicy: pol.approvalPolicy, sandbox: pol.sandbox,
      });
      this.threadId = r.thread.id;
      this.sink.patchMeta({ agentSessionId: r.thread.id, model: r.model });
    } else {
      this.server.handlers.set(this.threadId, this);
      const r = await this.server.request('thread/resume', {
        threadId: this.threadId, cwd: this.meta.cwd, model: this.meta.model || null,
        approvalPolicy: pol.approvalPolicy, sandbox: pol.sandbox, excludeTurns: true,
      });
      if (r?.model) this.sink.patchMeta({ model: r.model });
    }
    this.server.handlers.set(this.threadId!, this);
    this.gen = this.server.generation;
  }

  async send(text: string, images: Attachment[]) {
    if (this.closed) throw new Error('session closed');
    this.sink.setState('running');
    try {
      await this.ensureThread();
      const input: any[] = [];
      if (text) input.push({ type: 'text', text, text_elements: [] });
      for (const a of images) input.push({ type: 'localImage', path: a.path });
      if (this.activeTurn) {
        try {
          await this.server.request('turn/steer', { threadId: this.threadId, input, expectedTurnId: this.activeTurn });
          return;
        } catch { /* turn ended meanwhile: start a new one */ }
      }
      const pol = modeToPolicy(this.meta.mode, this.meta.cwd);
      const r = await this.server.request('turn/start', {
        threadId: this.threadId, input, approvalPolicy: pol.approvalPolicy, sandboxPolicy: pol.sandboxPolicy,
        model: this.meta.model || null, effort: this.meta.effort || null,
      });
      if (r?.turn?.id && !this.activeTurn) this.beginTurn(r.turn.id);
    } catch (e: any) {
      this.sink.emit({ kind: 'info', level: 'error', text: `Codex 오류: ${e?.message ?? e}` });
      this.sink.setState('error');
    }
  }

  private beginTurn(id: string) {
    if (this.activeTurn === id) return;
    this.activeTurn = id;
    this.turnStartedAt = Date.now();
    this.sink.emit({ kind: 'turn_start' });
    this.sink.setState('running');
  }

  onNotification(method: string, p: any) {
    switch (method) {
      case 'turn/started': this.beginTurn(p.turn.id); break;
      case 'turn/completed': {
        const t = p.turn;
        if (this.activeTurn !== t.id && this.activeTurn !== null) break;
        this.activeTurn = null;
        const status = t.status === 'interrupted' ? 'interrupted' : t.status === 'failed' ? 'failed' : 'completed';
        const last = this.lastUsage?.last;
        this.sink.emit({
          kind: 'turn_end', status, error: t.error?.message,
          durationMs: t.durationMs ?? Date.now() - this.turnStartedAt,
          inputTokens: last?.inputTokens, outputTokens: last?.outputTokens,
        });
        this.cancelPending();
        this.sink.setState('idle');
        break;
      }
      case 'item/started':
        if (p.item?.type === 'fileChange') this.fileChanges.set(p.item.id, changesToDiffs(p.item.changes));
        this.tr.started(p.item);
        break;
      case 'item/completed': this.tr.completed(p.item); this.fileChanges.delete(p.item?.id); break;
      case 'item/agentMessage/delta': this.sink.emit({ kind: 'assistant_delta', itemId: p.itemId, text: p.delta }); break;
      case 'item/plan/delta': this.sink.emit({ kind: 'assistant_delta', itemId: p.itemId, text: p.delta }); break;
      case 'item/reasoning/summaryTextDelta': this.sink.emit({ kind: 'reasoning_delta', itemId: p.itemId, text: p.delta }); break;
      case 'item/commandExecution/outputDelta': this.sink.emit({ kind: 'tool_output_delta', itemId: p.itemId, text: p.delta }); break;
      case 'turn/plan/updated':
        this.sink.emit({ kind: 'plan', explanation: p.explanation, steps: (p.plan ?? []).map((s: any) => ({ text: s.step, status: s.status })) });
        break;
      case 'thread/tokenUsage/updated':
        this.lastUsage = p.tokenUsage;
        this.sink.patchMeta({
          usage: {
            inputTokens: p.tokenUsage?.total?.inputTokens, outputTokens: p.tokenUsage?.total?.outputTokens,
            contextTokens: p.tokenUsage?.last?.totalTokens, contextWindow: p.tokenUsage?.modelContextWindow ?? undefined,
          },
        });
        break;
      case 'thread/name/updated':
        if (p.name || p.threadName) this.sink.patchMeta({ title: p.name ?? p.threadName });
        break;
      case 'error':
        this.sink.emit({ kind: 'info', level: p.willRetry ? 'warn' : 'error', text: `${p.willRetry ? '재시도 중: ' : ''}${p.error?.message ?? 'error'}` });
        break;
      case 'model/rerouted':
        this.sink.emit({ kind: 'info', level: 'warn', text: `모델이 변경되었습니다: ${p.toModel ?? p.model ?? ''}` });
        break;
      case 'serverRequest/resolved':
        for (const [reqId, pr] of this.pending) {
          if (pr.rpcId === p.requestId) {
            this.pending.delete(reqId);
            this.sink.emit({ kind: 'permission_resolved', reqId, decision: 'resolved' });
          }
        }
        if (!this.pending.size) this.sink.setState(this.activeTurn ? 'running' : 'idle');
        break;
    }
  }

  onRequest(id: number | string, method: string, p: any) {
    const reqId = `${this.threadId}:${id}`;
    switch (method) {
      case 'item/commandExecution/requestApproval':
        this.pending.set(reqId, { rpcId: id, method, params: p });
        this.sink.emit({
          kind: 'permission_request', reqId, type: 'tool', tool: 'bash', name: 'shell',
          title: p.networkApprovalContext ? '네트워크 접근을 허용할까요?' : '명령 실행을 허용할까요?',
          detail: [p.command, p.reason ? `이유: ${p.reason}` : ''].filter(Boolean).join('\n'),
          input: { command: p.command, cwd: p.cwd }, canAllowSession: true,
        });
        break;
      case 'item/fileChange/requestApproval':
        this.pending.set(reqId, { rpcId: id, method, params: p });
        this.sink.emit({
          kind: 'permission_request', reqId, type: 'tool', tool: 'edit', name: 'apply_patch',
          title: '파일 수정을 허용할까요?', detail: p.reason ?? (p.grantRoot ? `${p.grantRoot} 쓰기 권한 요청` : undefined),
          diffs: this.fileChanges.get(p.itemId), canAllowSession: true,
        });
        break;
      case 'item/tool/requestUserInput': {
        this.pending.set(reqId, { rpcId: id, method, params: p });
        const questions: Question[] = (p.questions ?? []).map((q: any) => ({
          id: q.id, header: q.header, question: q.question, allowOther: q.isOther || !q.options?.length,
          options: (q.options ?? []).map((o: any) => ({ label: o.label, description: o.description })),
        }));
        this.sink.emit({ kind: 'permission_request', reqId, type: 'question', title: 'Codex가 질문합니다', questions });
        break;
      }
      case 'item/permissions/requestApproval':
        this.pending.set(reqId, { rpcId: id, method, params: p });
        this.sink.emit({
          kind: 'permission_request', reqId, type: 'tool', tool: 'other', name: 'permissions',
          title: '추가 권한을 허용할까요?', detail: [p.reason, JSON.stringify(p.permissions, null, 2)].filter(Boolean).join('\n'),
          canAllowSession: true,
        });
        break;
      default:
        this.server.respondError(id, `agentdeck does not support ${method}`);
        return;
    }
    this.sink.setState('waiting');
  }

  answer(reqId: string, ans: PermissionAnswer): boolean {
    const pr = this.pending.get(reqId);
    if (!pr) return false;
    this.pending.delete(reqId);
    const allow = ans.choice !== 'deny';
    switch (pr.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        this.server.respond(pr.rpcId, { decision: ans.choice === 'allow_session' ? 'acceptForSession' : allow ? 'accept' : 'decline' });
        break;
      case 'item/tool/requestUserInput': {
        const answers: Record<string, { answers: string[] }> = {};
        for (const [k, v] of Object.entries(ans.answers ?? {})) answers[k] = { answers: v };
        this.server.respond(pr.rpcId, { answers: allow ? answers : {} });
        break;
      }
      case 'item/permissions/requestApproval':
        this.server.respond(pr.rpcId, allow
          ? { permissions: pr.params.permissions ?? {}, scope: ans.choice === 'allow_session' ? 'session' : 'turn' }
          : { permissions: {}, scope: 'turn' });
        break;
    }
    this.sink.emit({ kind: 'permission_resolved', reqId, decision: ans.choice });
    this.sink.setState(this.pending.size ? 'waiting' : this.activeTurn ? 'running' : 'idle');
    return true;
  }

  private cancelPending() {
    for (const [reqId, pr] of this.pending) {
      if (pr.method === 'item/tool/requestUserInput') this.server.respond(pr.rpcId, { answers: {} });
      else if (pr.method === 'item/permissions/requestApproval') this.server.respond(pr.rpcId, { permissions: {}, scope: 'turn' });
      else this.server.respond(pr.rpcId, { decision: 'cancel' });
      this.sink.emit({ kind: 'permission_resolved', reqId, decision: 'cancelled' });
    }
    this.pending.clear();
  }

  onDisconnect() {
    this.gen = -1;
    this.pending.clear();
    if (this.activeTurn) {
      this.activeTurn = null;
      this.sink.emit({ kind: 'turn_end', status: 'failed', error: 'codex app-server가 종료되었습니다' });
    }
    this.sink.setState('idle');
  }

  async interrupt() {
    if (!this.threadId || !this.activeTurn) return;
    this.cancelPending();
    try { await this.server.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurn }); }
    catch (e: any) { this.sink.emit({ kind: 'info', level: 'warn', text: `중단 실패: ${e?.message ?? e}` }); }
  }

  async setMode(mode: string) {
    this.meta.mode = mode;
    this.sink.patchMeta({ mode });
    if (this.activeTurn) this.sink.emit({ kind: 'info', text: '권한 모드는 다음 턴부터 적용됩니다' });
  }

  async setModel(model: string) {
    this.meta.model = model;
    this.sink.patchMeta({ model });
  }

  async setEffort(effort: string) {
    this.meta.effort = effort || undefined;
    this.sink.patchMeta({ effort: effort || undefined });
    if (this.activeTurn) this.sink.emit({ kind: 'info', text: '노력치는 다음 턴부터 적용됩니다' });
  }

  async command(name: string, args: string): Promise<boolean> {
    const fail = (e: any) => this.sink.emit({ kind: 'info', level: 'error', text: `/${name} 실패: ${e?.message ?? e}` });
    switch (name) {
      case 'compact':
      case 'review': {
        if (this.activeTurn) { this.sink.emit({ kind: 'info', level: 'warn', text: `작업이 끝난 뒤에 /${name}을 실행하세요` }); return true; }
        this.sink.setState('running');
        try {
          await this.ensureThread();
          if (name === 'compact') {
            this.sink.emit({ kind: 'info', text: '대화를 압축하는 중…' });
            await this.server.request('thread/compact/start', { threadId: this.threadId });
          } else {
            const [k, v] = [args.split(/\s+/)[0], args.split(/\s+/).slice(1).join(' ')];
            const target = !args ? { type: 'uncommittedChanges' }
              : k === 'base' && v ? { type: 'baseBranch', branch: v }
              : k === 'commit' && v ? { type: 'commit', sha: v, title: null }
              : { type: 'custom', instructions: args };
            const r = await this.server.request('review/start', { threadId: this.threadId, target, delivery: 'inline' });
            if (r?.turn?.id && !this.activeTurn) this.beginTurn(r.turn.id);
          }
        } catch (e) { fail(e); this.sink.setState('idle'); }
        return true;
      }
      case 'init':
        await this.send(INIT_PROMPT, []);
        return true;
      case 'rename':
        if (!args) { this.sink.emit({ kind: 'info', level: 'warn', text: '/rename 뒤에 새 이름을 적어 주세요' }); return true; }
        this.sink.patchMeta({ title: args.slice(0, 200) });
        if (this.threadId) this.server.request('thread/name/set', { threadId: this.threadId, name: args }).catch(() => {});
        return true;
      case 'status': {
        const u = this.lastUsage;
        const ctx = u?.last?.totalTokens && u?.modelContextWindow ? `${Math.round(u.last.totalTokens / 1000)}k / ${Math.round(u.modelContextWindow / 1000)}k (${Math.round((u.last.totalTokens / u.modelContextWindow) * 100)}%)` : '아직 모름';
        this.sink.emit({
          kind: 'info',
          text: [`모델: ${this.meta.model || '기본값'}`, `모드: ${this.meta.mode}`, `폴더: ${this.meta.cwd}`, `스레드: ${this.threadId ?? '아직 시작 전'}`, `컨텍스트: ${ctx}`].join('\n'),
        });
        return true;
      }
      case 'diff': {
        const id = `diff-${Date.now()}`;
        this.sink.emit({ kind: 'tool_start', itemId: id, tool: 'bash', name: 'shell', title: 'git diff', input: { command: 'git diff', cwd: this.meta.cwd } });
        const out = await new Promise<{ ok: boolean; text: string }>((resolve) => {
          execFile('git', ['-c', 'core.pager=cat', 'diff', '--stat', '--patch', 'HEAD'], { cwd: this.meta.cwd, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
            resolve({ ok: !err, text: err ? String(stderr || err.message) : stdout || '변경 사항이 없습니다' }));
        });
        this.sink.emit({ kind: 'tool_end', itemId: id, ok: out.ok, output: truncate(out.text) });
        return true;
      }
    }
    return false;
  }

  close() {
    this.closed = true;
    this.cancelPending();
    if (this.threadId) {
      this.server.handlers.delete(this.threadId);
      this.server.request('thread/unsubscribe', { threadId: this.threadId }).catch(() => {});
    }
  }
}

export class CodexDriver implements AgentDriver {
  kind = 'codex' as const;
  async commands(): Promise<SlashCommand[]> { return CODEX_COMMANDS; }
  private server: CodexServer;
  private models: AgentInfo['models'] | null = null;
  private choice: BinChoice;
  private usageCache: { at: number; value: AgentUsage } | null = null;

  constructor(private configured?: string) {
    this.choice = { bin: configured ?? bundledCodexBin() ?? 'codex', source: configured ? 'config' : 'bundled' };
    this.server = new CodexServer(this.choice.bin!);
  }

  /** pick the binary (again, e.g. after an update); takes effect when the app-server next starts */
  async refresh() {
    this.choice = await pickCodex(this.configured);
    this.server.bin = this.choice.bin!;
    console.log(`[codex] ${this.choice.source === 'bundled' ? 'AgentDeck에 포함된' : this.choice.bin} codex ${this.choice.version ?? ''}`.trim());
  }

  async info(): Promise<AgentInfo> {
    const base: AgentInfo = { agent: 'codex', available: false, models: [], modes: MODES, defaultMode: 'auto' };
    try {
      await this.server.ensure();
      if (!this.models) {
        try {
          const r = await withTimeout(this.server.request('model/list', {}), 20000, 'model/list timed out');
          this.models = (r?.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({
            id: m.model ?? m.id, label: m.displayName ?? m.model, description: m.description, isDefault: m.isDefault,
            efforts: Array.isArray(m.supportedReasoningEfforts)
              ? m.supportedReasoningEfforts.map((e: any) => ({ id: String(e.reasoningEffort), label: effortLabel(String(e.reasoningEffort)), description: effortText(String(e.reasoningEffort)) ?? (e.description || undefined) }))
              : undefined,
            defaultEffort: m.defaultReasoningEffort || undefined,
          }));
        } catch { this.models = []; }
      }
      // "Default" runs the catalog's default model, so it takes that model's levels
      const def = this.models?.find((m) => m.isDefault);
      const models = [
        { id: '', label: 'Default', description: 'config.toml 기본값', isDefault: true, efforts: def?.efforts, defaultEffort: def?.defaultEffort },
        ...(this.models ?? []),
      ];
      return { ...base, available: true, version: this.server.version, models, efforts: CODEX_EFFORTS };
    } catch (e: any) {
      return { ...base, error: String(e?.message ?? e) };
    }
  }

  create(meta: SessionMeta, sink: AgentSink): AgentRuntime {
    return new CodexRuntime(this.server, meta, sink);
  }

  async listExisting(cwd?: string): Promise<ExistingSession[]> {
    const r = await this.server.call('thread/list', { limit: 60, cwd: cwd || null, sortKey: 'updated_at' }).catch(() =>
      this.server.call('thread/list', { limit: 60, cwd: cwd || null }));
    return (r?.data ?? []).map((t: any) => ({
      agent: 'codex' as const, id: t.id, title: t.name || t.preview || t.id, cwd: t.cwd,
      updatedAt: (t.updatedAt ?? t.createdAt) * 1000, gitBranch: t.gitInfo?.branch ?? undefined,
    }));
  }

  async loadHistory(id: string): Promise<EventBody[]> {
    const out: EventBody[] = [];
    const tr = new CodexTranslator((b) => out.push(b));
    const r = await this.server.call('thread/read', { threadId: id, includeTurns: true });
    for (const turn of r?.thread?.turns ?? []) {
      for (const item of turn.items ?? []) {
        if (item.type === 'userMessage') {
          const text = (item.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
          if (text) out.push({ kind: 'user_message', text });
          continue;
        }
        tr.started(item);
        tr.completed(item);
      }
    }
    return out;
  }

  // ---------- following a thread used outside AgentDeck ----------

  async transcriptPath(id: string): Promise<string | null> {
    const r = await this.server.call('thread/read', { threadId: id, includeTurns: false });
    return r?.thread?.path ?? null;
  }

  async readTranscript(id: string, _cwd: string, cursor?: string): Promise<{ events: EventBody[]; cursor: string }> {
    const r = await this.server.call('thread/read', { threadId: id, includeTurns: true });
    const items: any[] = (r?.thread?.turns ?? []).flatMap((t: any) => t.items ?? []);
    const from = cursor === undefined ? items.length : Number(cursor);
    if (!Number.isFinite(from) || from >= items.length) return { events: [], cursor: String(items.length) };
    const out: EventBody[] = [];
    const tr = new CodexTranslator((b) => out.push(b));
    for (const item of items.slice(from)) {
      if (item.type === 'userMessage') {
        const text = (item.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
        if (text) out.push({ kind: 'user_message', text });
        continue;
      }
      tr.started(item);
      tr.completed(item);
    }
    return { events: out, cursor: String(items.length) };
  }

  /** the codex executable (may be codex.js) */
  cliPath(): string | null { return this.choice.source === 'missing' ? null : this.choice.bin ?? null; }

  /** write one value of ~/.codex/config.toml through the app-server */
  async configWrite(keyPath: string, value: unknown): Promise<void> {
    await withTimeout(this.server.call('config/value/write', { keyPath, value, mergeStrategy: 'upsert' }), 20000, '설정을 저장하지 못했습니다');
  }

  /** each MCP server's state: the app-server connects to them and lists their tools */
  async mcpStatus(): Promise<McpLive[]> {
    const out: McpLive[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await withTimeout(this.server.call('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 100, cursor }), 45000, 'MCP 상태를 확인하지 못했습니다');
      for (const s of r?.data ?? []) {
        // the ChatGPT apps run through Codex's own server; they are listed as apps
        if (String(s.name).startsWith('codex_apps')) continue;
        const tools = s.tools ? Object.keys(s.tools).length : undefined;
        const needsAuth = s.authStatus === 'notLoggedIn' || s.runtimeStatus === 'authenticationRequired';
        const status: McpLive['status'] = s.runtimeStatus === 'disabled' ? 'disabled'
          : s.toolsError ? (needsAuth ? 'needs-auth' : 'failed')
          : needsAuth && !tools ? 'needs-auth' : 'connected';
        // rmcp errors carry the whole transport type name: keep the message
        const error = status === 'failed' && s.toolsError ? String(s.toolsError).replace(/\s*Transport \[[^\s]*\]\s*/g, ' ').replace(/\s+/g, ' ').trim() : undefined;
        out.push({ name: s.name, status, error, url: s.httpUrl ?? undefined, tools: status === 'connected' ? tools : undefined, source: s.pluginId ? 'plugin' : undefined });
      }
      cursor = r?.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  /** the ChatGPT apps (connectors) of the signed-in account; empty without a ChatGPT sign-in */
  async apps(refetch = false): Promise<AppEntry[]> {
    const out: AppEntry[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await withTimeout(this.server.call('app/list', { limit: 200, cursor, forceRefetch: refetch }), 45000, '앱 목록을 받지 못했습니다');
      for (const a of r?.data ?? []) out.push({
        id: a.id, name: a.name, description: a.description ?? undefined, logoUrl: a.logoUrl ?? undefined,
        installUrl: a.installUrl ?? undefined, accessible: !!a.isAccessible, enabled: a.isEnabled !== false,
      });
      cursor = r?.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  // ---------- account ----------
  private loginFlow: (LoginFlow & { loginId?: string }) | null = null;
  onAuthChange?: () => void;

  async account(): Promise<AccountState> {
    const login = this.publicFlow();
    try {
      const r = await withTimeout(this.server.call('account/read', { refreshToken: false }), 20000, '계정 확인 시간 초과');
      const a = r?.account;
      if (!a) return { agent: 'codex', loggedIn: false, login };
      return {
        agent: 'codex', loggedIn: true, login,
        email: a.email ?? undefined, plan: a.planType ?? undefined, org: a.workspaceName ?? undefined,
        method: a.type === 'chatgpt' ? 'ChatGPT' : a.type === 'apiKey' ? 'API 키' : a.type,
      };
    } catch (e: any) {
      return { agent: 'codex', loggedIn: null, error: String(e?.message ?? e), login };
    }
  }

  /** device-code sign-in: open the URL anywhere and type the code; the app-server reports when it is done */
  async login(): Promise<LoginFlow> {
    this.cancelLogin();
    await this.server.ensure();
    this.server.onGlobal = (method, p) => {
      if (method !== 'account/login/completed' || !this.loginFlow) return;
      if (p?.loginId && this.loginFlow.loginId && p.loginId !== this.loginFlow.loginId) return;
      this.loginFlow.done = true;
      if (p?.success) { this.usageCache = null; this.onAuthChange?.(); }
      else this.loginFlow.error = p?.error || '로그인하지 못했습니다';
    };
    const r = await withTimeout(this.server.request('account/login/start', { type: 'chatgptDeviceCode' }), 30000, '로그인을 시작하지 못했습니다');
    this.loginFlow = { url: r.verificationUrl, userCode: r.userCode, needsCode: false, startedAt: Date.now(), loginId: r.loginId };
    return this.publicFlow()!;
  }

  private publicFlow(): LoginFlow | undefined {
    if (!this.loginFlow) return undefined;
    const { loginId: _id, ...flow } = this.loginFlow;
    return flow;
  }

  cancelLogin() {
    const id = this.loginFlow?.loginId;
    if (id && !this.loginFlow?.done) this.server.call('account/login/cancel', { loginId: id }).catch(() => {});
    this.loginFlow = null;
  }

  async logout(): Promise<void> {
    await withTimeout(this.server.call('account/logout', undefined), 20000, '로그아웃 시간 초과');
    this.usageCache = null;
    this.onAuthChange?.();
  }

  // ---------- plan usage ----------

  async usage(): Promise<AgentUsage> {
    if (this.usageCache && Date.now() - this.usageCache.at < 60_000) return this.usageCache.value;
    const base: AgentUsage = { agent: 'codex', windows: [], updatedAt: Date.now() };
    let value: AgentUsage;
    try {
      const r = await withTimeout(this.server.call('account/rateLimits/read', undefined), 20000, '사용량 조회 시간 초과');
      const rl = r?.rateLimits;
      const win = (w: any, fallback: string): UsageWindow | null => w ? {
        label: windowLabel(w.windowDurationMins, fallback), usedPercent: w.usedPercent ?? null,
        resetsAt: w.resetsAt ? (w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt) : null,
      } : null;
      const windows = [win(rl?.primary, '5시간'), win(rl?.secondary, '주간')].filter((w): w is UsageWindow => !!w);
      value = windows.length ? { ...base, plan: rl?.planType ?? undefined, windows }
        : { ...base, plan: rl?.planType ?? undefined, error: 'ChatGPT 요금제로 로그인한 경우에만 표시됩니다' };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      value = { ...base, error: /auth|login/i.test(msg) ? 'ChatGPT 계정으로 로그인한 경우에만 표시됩니다' : msg };
    }
    this.usageCache = { at: Date.now(), value };
    return value;
  }

  // ---------- versions ----------

  async version(): Promise<VersionInfo> {
    const latest = await npmLatest('@openai/codex');
    const c = this.choice;
    const npmGlobal = c.source === 'system' && !!c.bin && isNpmGlobal(c.bin);
    return {
      current: c.source === 'missing' ? '설치 안 됨' : this.server.version || c.version || '?', latest,
      source: c.source === 'bundled' ? 'AgentDeck에 포함' : c.source === 'managed' ? 'AgentDeck이 업데이트한 사본' : c.source === 'missing' ? undefined : c.bin,
      canUpdate: c.source !== 'config' && !!npmBin(),
      note: c.source === 'config' ? 'config.json의 codexBin을 쓰는 중'
        : !npmBin() ? '서버에 npm(Node.js)이 없어 여기서 업데이트할 수 없습니다'
        : npmGlobal ? 'npm i -g @openai/codex@latest로 업데이트합니다'
        : `${c.source === 'missing' ? '설치하면' : '업데이트하면'} 최신 codex를 AgentDeck 폴더(~/.agentdeck/tools)에 받아 씁니다`,
    };
  }

  async update(): Promise<string> {
    if (this.choice.source === 'config') throw new Error('config.json의 codexBin을 쓰는 중입니다');
    let out: string;
    if (this.choice.source === 'system' && this.choice.bin && isNpmGlobal(this.choice.bin)) {
      const r = await run(npmBin() ?? 'npm', ['i', '-g', '@openai/codex@latest'], { timeout: 5 * 60_000 });
      if (r.code !== 0) throw new Error(r.out || 'npm i -g @openai/codex 실패');
      out = r.out;
    } else {
      out = await installManaged('codex');
    }
    await this.refresh();
    this.server.version = '';   // the running app-server is the old one until it restarts
    return out;
  }

  /** stop the app-server; the next request starts the (new) binary */
  restart() {
    this.refresh().catch(() => {}).finally(() => { this.models = null; this.server.stop(); });
  }

  shutdown() { this.server.stop(); }
}
