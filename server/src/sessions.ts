import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import type {
  AgentKind, CreateSessionReq, EventBody, ServerMsg, SessionMeta, TimelineEvent,
} from '../../shared/types.js';
import type { AgentDriver, AgentRuntime, AgentSink, Attachment, PermissionAnswer } from './adapters/base.js';
import type { Store } from './store.js';

export interface Notifier {
  /** called for things the user should hear about while away */
  notify(session: SessionMeta, title: string, body: string): void;
}

type Broadcast = (msg: ServerMsg, sessionId?: string) => void;

function gitBranch(cwd: string): Promise<string | undefined> {
  return new Promise((res) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 }, (err, out) => res(err ? undefined : out.trim()));
  });
}

export class SessionManager {
  private runtimes = new Map<string, AgentRuntime>();
  /** sessionId -> key -> accumulated live delta (not yet finalized) */
  private live = new Map<string, Map<string, EventBody>>();

  constructor(
    private store: Store,
    private drivers: Record<AgentKind, AgentDriver>,
    private broadcast: Broadcast,
    private notifier: Notifier,
    private resolveUpload: (id: string) => Attachment | undefined,
  ) {
    // Anything that was mid-turn when the server stopped is no longer running.
    for (const s of store.list()) {
      if (s.state === 'running' || s.state === 'waiting' || s.state === 'starting') {
        store.append(s.id, { kind: 'info', level: 'warn', text: '서버가 재시작되어 진행 중이던 작업이 중단되었습니다.' });
        store.append(s.id, { kind: 'turn_end', status: 'interrupted' });
        store.put({ ...s, state: 'idle', pending: 0 });
      } else if (s.pending) {
        store.put({ ...s, pending: 0 });
      }
    }
  }

  list() { return this.store.list(); }
  get(id: string) { return this.store.get(id); }

  history(id: string): { events: TimelineEvent[]; live: EventBody[] } {
    return { events: this.store.events(id), live: [...(this.live.get(id)?.values() ?? [])] };
  }

  private update(id: string, patch: Partial<SessionMeta>) {
    const cur = this.store.get(id);
    if (!cur) return;
    const next = { ...cur, ...patch };
    if (patch.usage) next.usage = { ...cur.usage, ...patch.usage };
    this.store.put(next);
    this.broadcast({ t: 'session', session: next });
  }

  private sinkFor(id: string): AgentSink {
    return {
      emit: (body) => this.emit(id, body),
      setState: (state) => {
        const cur = this.store.get(id);
        if (cur && cur.state !== state) this.update(id, { state, updatedAt: Date.now() });
      },
      patchMeta: (patch) => this.update(id, patch),
    };
  }

  private emit(id: string, body: EventBody) {
    const meta = this.store.get(id);
    if (!meta) return;
    const live = this.live.get(id) ?? new Map<string, EventBody>();
    this.live.set(id, live);

    if (body.kind === 'assistant_delta' || body.kind === 'reasoning_delta' || body.kind === 'tool_output_delta') {
      const key = `${body.kind}:${body.itemId}`;
      const prev = live.get(key) as typeof body | undefined;
      live.set(key, prev ? { ...prev, text: prev.text + body.text } : { ...body });
      this.broadcast({ t: 'event', sessionId: id, event: { ...body, ts: Date.now() } }, id);
      return;
    }

    if (body.kind === 'assistant_message') live.delete(`assistant_delta:${body.itemId}`);
    if (body.kind === 'reasoning') live.delete(`reasoning_delta:${body.itemId}`);
    if (body.kind === 'tool_end') live.delete(`tool_output_delta:${body.itemId}`);
    if (body.kind === 'turn_end') live.clear();

    const ev = this.store.append(id, body);
    this.broadcast({ t: 'event', sessionId: id, event: ev }, id);

    const patch: Partial<SessionMeta> = { updatedAt: Date.now() };
    if (body.kind === 'permission_request') {
      patch.pending = (meta.pending ?? 0) + 1;
      const what = body.type === 'question' ? '질문에 답해 주세요' : body.type === 'plan' ? '계획 승인을 기다립니다' : `${body.title}${body.detail ? '\n' + body.detail.slice(0, 120) : ''}`;
      this.notifier.notify(meta, `${meta.agent === 'claude' ? 'Claude' : 'Codex'} · ${meta.title}`, what);
    } else if (body.kind === 'permission_resolved') {
      patch.pending = Math.max(0, (meta.pending ?? 0) - 1);
    } else if (body.kind === 'turn_end') {
      patch.unread = true;
      patch.pending = 0;
      const msg = body.status === 'completed' ? '작업을 마쳤습니다' : body.status === 'interrupted' ? '중단되었습니다' : `실패: ${body.error ?? ''}`;
      const lastText = [...this.store.events(id)].reverse().find((e) => e.kind === 'assistant_message') as any;
      this.notifier.notify(meta, `${meta.agent === 'claude' ? 'Claude' : 'Codex'} · ${meta.title}`,
        body.status === 'completed' && lastText ? String(lastText.text).slice(0, 160) : msg);
    }
    this.update(id, patch);
  }

  private runtime(id: string): AgentRuntime {
    let rt = this.runtimes.get(id);
    if (rt) return rt;
    const meta = this.store.get(id);
    if (!meta) throw new Error('no such session');
    rt = this.drivers[meta.agent].create({ ...meta }, this.sinkFor(id));
    this.runtimes.set(id, rt);
    return rt;
  }

  async create(req: CreateSessionReq): Promise<SessionMeta> {
    const driver = this.drivers[req.agent];
    if (!driver) throw new Error(`unknown agent ${req.agent}`);
    if (!existsSync(req.cwd) || !statSync(req.cwd).isDirectory()) throw new Error(`폴더가 없습니다: ${req.cwd}`);
    const info = await driver.info();
    const now = Date.now();
    const meta: SessionMeta = {
      id: randomUUID(),
      agent: req.agent,
      title: req.title || (req.prompt ? req.prompt.replace(/\s+/g, ' ').slice(0, 60) : req.resumeId ? '이어온 세션' : '새 세션'),
      cwd: req.cwd,
      model: req.model || undefined,
      mode: req.mode || info.defaultMode,
      agentSessionId: req.resumeId,
      state: 'idle',
      createdAt: now,
      updatedAt: now,
      pending: 0,
      gitBranch: await gitBranch(req.cwd),
    };
    this.store.put(meta);
    this.broadcast({ t: 'session', session: meta });
    if (req.resumeId) {
      try {
        const hist = await driver.loadHistory(req.resumeId, req.cwd);
        for (const b of hist) this.store.append(meta.id, b);
        this.store.append(meta.id, { kind: 'info', text: `기존 ${req.agent === 'claude' ? 'Claude' : 'Codex'} 세션을 이어받았습니다. 같은 세션을 터미널에서 동시에 쓰지 마세요.` });
      } catch (e: any) {
        this.store.append(meta.id, { kind: 'info', level: 'warn', text: `이전 기록을 불러오지 못했습니다: ${e?.message ?? e}` });
      }
    }
    if (req.prompt || req.images?.length) {
      // do not wait for the turn: a turn can sit on an approval for hours
      this.send(meta.id, req.prompt ?? '', req.images ?? []).catch((e) =>
        this.emit(meta.id, { kind: 'info', level: 'error', text: `시작하지 못했습니다: ${e?.message ?? e}` }));
    }
    return this.store.get(meta.id)!;
  }

  async send(id: string, text: string, imageIds: string[]) {
    const meta = this.store.get(id);
    if (!meta) throw new Error('no such session');
    const images = imageIds.map((u) => this.resolveUpload(u)).filter((a): a is Attachment => !!a);
    const queued = meta.state === 'running' || meta.state === 'waiting';
    this.emit(id, { kind: 'user_message', text, images: imageIds.length ? imageIds : undefined, queued: queued || undefined });
    if (meta.archived) this.update(id, { archived: false });
    const rt = this.runtime(id);
    rt.send(text, images).catch((e) => {
      this.emit(id, { kind: 'info', level: 'error', text: `전송 실패: ${e?.message ?? e}` });
      this.sinkFor(id).setState('error');
    });
  }

  async interrupt(id: string) { await this.runtimes.get(id)?.interrupt(); }

  answer(id: string, reqId: string, ans: PermissionAnswer) {
    const ok = this.runtimes.get(id)?.answer(reqId, ans);
    if (!ok) {
      // stale request (e.g. after a restart): mark it resolved so the UI stops asking
      this.emit(id, { kind: 'permission_resolved', reqId, decision: 'expired' });
    }
  }

  async setMode(id: string, mode: string) {
    const rt = this.runtimes.get(id);
    if (rt) await rt.setMode(mode); else this.update(id, { mode });
  }

  async setModel(id: string, model: string) {
    const rt = this.runtimes.get(id);
    if (rt) await rt.setModel(model); else this.update(id, { model: model || undefined });
  }

  markRead(id: string) {
    const m = this.store.get(id);
    if (m?.unread) this.update(id, { unread: false });
  }

  patch(id: string, p: { title?: string; archived?: boolean }) {
    const clean: Partial<SessionMeta> = {};
    if (typeof p.title === 'string' && p.title.trim()) clean.title = p.title.trim().slice(0, 200);
    if (typeof p.archived === 'boolean') clean.archived = p.archived;
    this.update(id, clean);
    if (p.archived) this.closeRuntime(id);
  }

  private closeRuntime(id: string) {
    const rt = this.runtimes.get(id);
    if (rt) { rt.close(); this.runtimes.delete(id); }
    this.live.delete(id);
  }

  remove(id: string) {
    this.closeRuntime(id);
    this.store.remove(id);
    this.broadcast({ t: 'session_removed', sessionId: id });
  }

  shutdown() {
    for (const [id] of this.runtimes) this.closeRuntime(id);
    this.store.flush();
  }
}
