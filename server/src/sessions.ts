import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import type {
  AgentKind, CreateSessionReq, EventBody, ServerMsg, SessionMeta, TimelineEvent,
} from '../../shared/types.js';
import type { AgentDriver, AgentRuntime, AgentSink, Attachment, PermissionAnswer, TeamApi, TeamMember } from './adapters/base.js';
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

const WAIT_MS = 10 * 60_000;
const REPLY_MAX = 12_000;

export class SessionManager {
  private runtimes = new Map<string, AgentRuntime>();
  /** sessionId -> callbacks waiting for its turn to end */
  private turnWaiters = new Map<string, Array<() => void>>();
  /** sub-agent id -> lead id that should get a report when the sub-agent's turn ends */
  private reportTo = new Map<string, string>();
  /** lead id -> timestamps of automatic reports (loop guard) */
  private reportLog = new Map<string, number[]>();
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
      team: this.teamApi(id),
    };
  }

  // ---------------- teams ----------------
  // A team is one lead session plus the sessions whose parentId points at it.

  children(leadId: string) {
    return this.store.list().filter((s) => s.parentId === leadId && !s.archived);
  }

  private leadIdOf(id: string): string | null {
    const m = this.store.get(id);
    if (!m) return null;
    if (m.parentId && this.store.get(m.parentId)) return m.parentId;
    return this.children(id).length ? id : null;
  }

  private teamOf(id: string): SessionMeta[] {
    const lead = this.leadIdOf(id);
    if (!lead) return [];
    return [this.store.get(lead)!, ...this.children(lead)];
  }

  private findMember(fromId: string, target: string): SessionMeta {
    const team = this.teamOf(fromId).filter((m) => m.id !== fromId);
    const t = target.trim().toLowerCase();
    const hit = team.find((m) => m.id === target) ?? team.find((m) => m.title.toLowerCase() === t)
      ?? team.find((m) => m.title.toLowerCase().includes(t) || (m.role ?? '').toLowerCase().includes(t));
    if (!hit) throw new Error(`'${target}'라는 팀원이 없습니다. 팀원: ${team.map((m) => m.title).join(', ') || '없음'}`);
    return hit;
  }

  /** text of the most recent finished turn (top-level assistant messages after the last user message) */
  lastReply(id: string, max = REPLY_MAX): string {
    const evs = this.store.events(id);
    let i = evs.length - 1;
    while (i >= 0 && evs[i].kind !== 'user_message') i--;
    const parts = evs.slice(i + 1).filter((e) => e.kind === 'assistant_message' && !(e as any).parent).map((e: any) => String(e.text));
    const text = parts.join('\n\n').trim();
    return text.length > max ? '…' + text.slice(-max) : text;
  }

  private waitTurnEnd(id: string, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const list = this.turnWaiters.get(id) ?? [];
      const done = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const l = this.turnWaiters.get(id);
        if (l) this.turnWaiters.set(id, l.filter((f) => f !== done));
        resolve(false);
      }, ms);
      list.push(done);
      this.turnWaiters.set(id, list);
    });
  }

  private teamApi(id: string): TeamApi {
    const self = () => this.store.get(id);
    return {
      self: () => {
        const me = self();
        const lead = this.leadIdOf(id);
        if (!me || !lead) return null;
        return { name: me.title, isLead: lead === id, role: me.role, task: me.task, leadName: this.store.get(lead)?.title };
      },
      members: () => this.teamOf(id).map((m): TeamMember => ({
        id: m.id, name: m.title, agent: m.agent, isLead: !m.parentId, role: m.role, task: m.task, state: m.state, pending: m.pending,
      })),
      lastReply: (target) => this.lastReply(this.findMember(id, target).id),
      delegate: async (target, message, wait) => {
        const me = self()!;
        const to = this.findMember(id, target);
        const ended = wait ? this.waitTurnEnd(to.id, WAIT_MS) : null;
        await this.send(to.id, message, [], { id, name: me.title });
        if (!ended) {
          this.reportTo.set(to.id, id);
          return `${to.title}에게 보냈습니다. 작업이 끝나면 결과가 새 메시지로 자동 보고됩니다.`;
        }
        if (!(await ended)) {
          this.reportTo.set(to.id, id);
          return `${to.title}가 아직 작업 중입니다 (10분 경과). 끝나면 결과가 자동 보고됩니다.`;
        }
        const m = this.store.get(to.id);
        return `[${to.title} 결과 · ${m?.state === 'error' ? '오류' : '완료'}]\n\n${this.lastReply(to.id) || '(답변 없음)'}`;
      },
      report: async (message) => {
        const me = self()!;
        const lead = this.leadIdOf(id);
        if (!lead || lead === id) throw new Error('보고할 리더가 없습니다');
        await this.send(lead, message, [], { id, name: me.title });
        return '리더에게 보고했습니다.';
      },
    };
  }

  /** after a sub-agent finishes work its lead handed over, pass the result back */
  private autoReport(subId: string, status: string) {
    const leadId = this.reportTo.get(subId);
    if (!leadId) return;
    this.reportTo.delete(subId);
    const sub = this.store.get(subId);
    const lead = this.store.get(leadId);
    if (!sub || !lead || lead.archived) return;
    const now = Date.now();
    const log = (this.reportLog.get(leadId) ?? []).filter((t) => now - t < 30 * 60_000);
    if (log.length >= 30) {
      this.emit(leadId, { kind: 'info', level: 'warn', text: '자동 보고가 30분 동안 30번을 넘어 잠시 멈췄습니다. 루프가 아닌지 확인해 주세요.' });
      return;
    }
    log.push(now);
    this.reportLog.set(leadId, log);
    const label = status === 'completed' ? '완료' : status === 'interrupted' ? '중단됨' : '실패';
    const body = `[${sub.title} 보고 · ${label}]\n\n${this.lastReply(subId) || '(답변 없음)'}`;
    this.send(leadId, body, [], { id: subId, name: sub.title }).catch(() => {});
  }

  /** forward a member's latest reply to another session (manual bridge from the team view) */
  async forward(fromId: string, toId: string) {
    const from = this.store.get(fromId);
    if (!from || !this.store.get(toId)) throw new Error('no such session');
    const text = this.lastReply(fromId);
    if (!text) throw new Error('전달할 답변이 없습니다');
    await this.send(toId, `[${from.title}의 결과]\n\n${text}`, [], { id: fromId, name: from.title });
  }

  private notifyTeamChange(ids: Iterable<string | undefined>) {
    for (const id of new Set(ids)) if (id) this.runtimes.get(id)?.teamChanged?.();
  }

  setTeam(id: string, p: { parentId?: string | null; role?: string; task?: string }) {
    const me = this.store.get(id);
    if (!me) throw new Error('no such session');
    const touched = [id, me.parentId, ...this.children(id).map((c) => c.id)];
    const patch: Partial<SessionMeta> = {};
    if (p.parentId !== undefined) {
      if (p.parentId) {
        const lead = this.store.get(p.parentId);
        if (!lead) throw new Error('리더 세션이 없습니다');
        if (p.parentId === id) throw new Error('자기 자신을 리더로 정할 수 없습니다');
        if (lead.parentId) throw new Error('서브에이전트 아래에는 다시 서브에이전트를 둘 수 없습니다');
        if (this.children(id).length) throw new Error('이미 서브에이전트가 있는 세션은 다른 팀에 들어갈 수 없습니다');
        patch.parentId = p.parentId;
        touched.push(p.parentId, ...this.children(p.parentId).map((c) => c.id));
      } else {
        patch.parentId = undefined;
        this.reportTo.delete(id);
      }
    }
    if (typeof p.role === 'string') patch.role = p.role.trim().slice(0, 60) || undefined;
    if (typeof p.task === 'string') patch.task = p.task.trim().slice(0, 4000) || undefined;
    this.update(id, patch);
    this.notifyTeamChange(touched);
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

    if (body.kind === 'turn_end') {
      const waiters = this.turnWaiters.get(id);
      this.turnWaiters.delete(id);
      waiters?.forEach((f) => f());
      if (!waiters?.length) setTimeout(() => this.autoReport(id, body.status), 0);
      else this.reportTo.delete(id);
    }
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
    const lead = req.parentId ? this.store.get(req.parentId) : undefined;
    if (req.parentId && (!lead || lead.parentId)) throw new Error('리더로 지정할 수 없는 세션입니다');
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
      parentId: lead?.id,
      role: req.role?.trim().slice(0, 60) || undefined,
      task: req.task?.trim().slice(0, 4000) || undefined,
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
    if (lead) this.notifyTeamChange([lead.id, ...this.children(lead.id).map((c) => c.id)]);
    // a sub-agent created with a task starts on it right away
    let prompt = req.prompt;
    if (!prompt && lead && meta.task && req.start !== false) {
      prompt = `[AgentDeck 팀] 당신은 '${lead.title}' 팀의 서브에이전트 '${meta.title}'입니다.`
        + (meta.role ? ` 역할: ${meta.role}.` : '') + `\n\n${meta.task}`;
    }
    if (prompt || req.images?.length) {
      // do not wait for the turn: a turn can sit on an approval for hours
      this.send(meta.id, prompt ?? '', req.images ?? []).catch((e) =>
        this.emit(meta.id, { kind: 'info', level: 'error', text: `시작하지 못했습니다: ${e?.message ?? e}` }));
    }
    return this.store.get(meta.id)!;
  }

  async send(id: string, text: string, imageIds: string[], from?: { id: string; name: string }) {
    const meta = this.store.get(id);
    if (!meta) throw new Error('no such session');
    const images = imageIds.map((u) => this.resolveUpload(u)).filter((a): a is Attachment => !!a);
    const queued = meta.state === 'running' || meta.state === 'waiting';
    this.emit(id, { kind: 'user_message', text, images: imageIds.length ? imageIds : undefined, queued: queued || undefined, from });
    // the user talking to a sub-agent directly cancels a pending automatic report
    if (!from) this.reportTo.delete(id);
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
    const kids = this.children(id);
    for (const c of kids) this.update(c.id, { parentId: undefined });
    this.notifyTeamChange(kids.map((c) => c.id));
    this.closeRuntime(id);
    this.store.remove(id);
    this.broadcast({ t: 'session_removed', sessionId: id });
  }

  shutdown() {
    for (const [id] of this.runtimes) this.closeRuntime(id);
    this.store.flush();
  }
}
