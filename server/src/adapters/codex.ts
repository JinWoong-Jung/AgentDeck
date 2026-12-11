import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import type { AgentInfo, EventBody, ExistingSession, FileDiff, Question, SessionMeta } from '../../../shared/types.js';
import { type AgentDriver, type AgentRuntime, type AgentSink, type Attachment, type PermissionAnswer, truncate } from './base.js';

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

function resolveCodexBin(custom?: string): string {
  if (custom) return custom;
  try {
    const req = createRequire(import.meta.url);
    const pkg = req.resolve('@openai/codex/package.json');
    const bin = join(dirname(pkg), 'bin', 'codex.js');
    if (existsSync(bin)) return bin;
  } catch { /* fall through */ }
  return 'codex';
}

interface Handler {
  onNotification(method: string, params: Json): void;
  onRequest(id: number | string, method: string, params: Json): void;
  onDisconnect(): void;
}

/** A single `codex app-server` child process speaking JSON-RPC over stdio. */
let bwrapNoted = false;

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}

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

  constructor(private bin: string) {}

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
    }
  }

  stop() {
    try { this.proc?.kill(); } catch { /* ignore */ }
  }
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
        model: this.meta.model || null,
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
  private server: CodexServer;
  private models: AgentInfo['models'] | null = null;

  constructor(bin?: string) {
    this.server = new CodexServer(resolveCodexBin(bin));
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
          }));
        } catch { this.models = []; }
      }
      const models = [{ id: '', label: 'Default', description: 'config.toml 기본값', isDefault: true }, ...(this.models ?? [])];
      return { ...base, available: true, version: this.server.version, models };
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

  shutdown() { this.server.stop(); }
}
