import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import type { HeldMessage,
  AgentKind, CreateSessionReq, NotifyKind, EventBody, ServerMsg, SessionMeta, SlashCommand, Team, TeamMemberRef, TimelineEvent,
} from '../../shared/types.js';
import type { AgentDriver, AgentRuntime, AgentSink, Attachment, PermissionAnswer, TeamApi, TeamMember } from './adapters/base.js';
import type { Store } from './store.js';

export interface Notifier {
  /** called for things the user should hear about while away */
  notify(session: SessionMeta, title: string, body: string, kind?: NotifyKind): void;
}

type Broadcast = (msg: ServerMsg, sessionId?: string) => void;

function gitBranch(cwd: string): Promise<string | undefined> {
  return new Promise((res) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 }, (err, out) => res(err ? undefined : out.trim()));
  });
}

const WAIT_MS = 10 * 60_000;
/** a team message to a conversation at least this long, idle past the prompt cache (1 hour), waits for the user */
const HOLD_MIN_CONTEXT = 80_000;
const HOLD_IDLE_MS = 55 * 60_000;
const SYNC_MS = 2000;

interface SyncState {
  agentId: string;
  path: string | null;
  /** when to look for the transcript file again if it was not found */
  retryAt: number;
  sig: string;
  /** AgentDeck itself wrote to the transcript; skip ahead instead of importing */
  own: boolean;
  /** ignore the file until then (our own process may still be flushing) */
  quietUntil: number;
  lastImport: number;
}
const REPLY_MAX = 12_000;

export class SessionManager {
  private runtimes = new Map<string, AgentRuntime>();
  /** sessionId -> callbacks waiting for its turn to end */
  private turnWaiters = new Map<string, Array<() => void>>();
  /** sub-agent id -> the agent that handed it work and should get a report when its turn ends */
  private reportTo = new Map<string, string>();
  /** receiving agent id -> timestamps of automatic reports (loop guard) */
  private reportLog = new Map<string, number[]>();
  /** sessionId -> key -> accumulated live delta (not yet finalized) */
  private live = new Map<string, Map<string, EventBody>>();
  /** following transcripts written outside AgentDeck */
  private sync = new Map<string, SyncState>();
  private syncTimer: NodeJS.Timeout;
  private polling = false;
  /** sessions whose agent process should restart once their turn ends (new CLI version) */
  private reloadAfterTurn = new Set<string>();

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
    this.syncTimer = setInterval(() => { this.pollSync().catch((e) => console.error('[sync]', e?.message ?? e)); }, SYNC_MS);
  }

  // ---------------- following the same conversation outside AgentDeck ----------------
  // A Claude/Codex session opened here can also be used in a terminal (or by Remote Control).
  // Its transcript file is watched; turns that AgentDeck did not run are imported as they appear.

  private syncState(m: SessionMeta): SyncState | null {
    if (!m.agentSessionId) return null;
    let st = this.sync.get(m.id);
    if (!st || st.agentId !== m.agentSessionId) {
      st = { agentId: m.agentSessionId, path: null, retryAt: 0, sig: '', own: false, quietUntil: 0, lastImport: 0 };
      this.sync.set(m.id, st);
    }
    return st;
  }

  /** forget the read position; the next poll starts from the current end of the transcript */
  private resetSync(id: string) {
    const m = this.store.get(id);
    const st = m && this.syncState(m);
    if (st) { st.own = true; st.sig = ''; }
  }

  private stopSync(id: string) { this.sync.delete(id); }

  /** AgentDeck is about to write to the transcript itself */
  private markOwn(id: string, quietMs = 0) {
    const m = this.store.get(id);
    const st = m && this.syncState(m);
    if (!st) return;
    st.own = true;
    st.quietUntil = Math.max(st.quietUntil, Date.now() + quietMs);
  }

  private async pollSync() {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const m of this.store.list()) {
        if (m.archived || !m.agentSessionId) continue;
        const d = this.drivers[m.agent];
        if (!d.readTranscript || !d.transcriptPath) continue;
        const st = this.syncState(m)!;
        const now = Date.now();
        if (!st.path) {
          if (now < st.retryAt) continue;
          st.path = await d.transcriptPath(m.agentSessionId, m.cwd).catch(() => null);
          if (!st.path) { st.retryAt = now + 30_000; continue; }
        }
        const s = await stat(st.path).catch(() => null);
        if (!s) { st.path = null; st.retryAt = now + 30_000; continue; }
        const sig = `${s.size}:${s.mtimeMs}`;
        if (sig === st.sig) continue;
        const cur = this.store.get(m.id);
        if (!cur || cur.agentSessionId !== st.agentId) continue;
        // our own turn is writing this file right now
        if (cur.state === 'running' || cur.state === 'waiting' || cur.state === 'starting') { st.own = true; continue; }
        if (now < st.quietUntil) continue;
        st.sig = sig;
        if (st.own || !cur.syncCursor) {
          st.own = false;
          const r = await d.readTranscript(st.agentId, cur.cwd).catch(() => null);
          if (r && r.cursor !== cur.syncCursor) this.update(m.id, { syncCursor: r.cursor });
          continue;
        }
        // codex answers thread/read from memory while the thread is loaded here; release it to read the file
        if (m.agent === 'codex' && this.runtimes.has(m.id)) {
          this.closeRuntime(m.id);
          await new Promise((r) => setTimeout(r, 300));
        }
        const r = await d.readTranscript(st.agentId, cur.cwd, cur.syncCursor).catch((e) => {
          console.error('[sync]', m.title, e?.message ?? e);
          return null;
        });
        if (!r) continue;
        if (r.events.length) this.importExternal(m.id, st, r.events);
        this.update(m.id, { syncCursor: r.cursor });
      }
    } finally {
      this.polling = false;
    }
  }

  private importExternal(id: string, st: SyncState, events: EventBody[]) {
    const now = Date.now();
    if (now - st.lastImport > 5 * 60_000) {
      this.emit(id, { kind: 'info', text: 'AgentDeck 밖(터미널 등)에서 이어진 대화를 가져왔습니다.' });
    }
    st.lastImport = now;
    for (const e of events) this.emit(id, e, true);
    // the agent process here still holds the old conversation; restart it so the next message resumes from disk
    const rt = this.runtimes.get(id);
    if (rt) this.closeRuntime(id);
    this.update(id, { externalAt: now, unread: true });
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
  // A team is built on its own page: one lead session and sub-agent sessions picked from the open ones.

  teams() { return this.store.teamList(); }

  /** the team a session is in, as lead or sub-agent */
  teamFor(id: string): Team | undefined {
    return this.store.teamList().find((t) => t.leadId === id || t.members.some((m) => m.sessionId === id));
  }

  private ref(id: string): TeamMemberRef | undefined {
    return this.teamFor(id)?.members.find((m) => m.sessionId === id);
  }

  children(leadId: string) {
    const t = this.store.teamList().find((x) => x.leadId === leadId);
    return (t?.members ?? []).map((m) => this.store.get(m.sessionId)).filter((m): m is SessionMeta => !!m && !m.archived);
  }

  private leadIdOf(id: string): string | null {
    const t = this.teamFor(id);
    if (!t?.leadId || !this.store.get(t.leadId)) return null;
    // a lead with nobody under it has no team to run
    if (t.leadId === id && !this.children(id).length) return null;
    return t.leadId;
  }

  /**
   * The agent a member works under: the sub-agent named by its parentId, or the main agent.
   * A parent that left the team or was archived hands its place to its own manager.
   */
  private managerOf(id: string): string | null {
    const lead = this.leadIdOf(id);
    if (!lead || lead === id) return null;
    const t = this.teamFor(id)!;
    let cur = id;
    for (let depth = 0; depth < 20; depth++) {
      const p = t.members.find((m) => m.sessionId === cur)?.parentId;
      if (!p || p === lead || p === id) return lead;
      const parent = this.store.get(p);
      if (parent && !parent.archived && t.members.some((m) => m.sessionId === p)) return p;
      cur = p;
    }
    return lead;
  }

  /** the members working directly under this one */
  private reportsOf(id: string): SessionMeta[] {
    return this.teamOf(id).filter((m) => m.id !== id && this.managerOf(m.id) === id);
  }

  private teamOf(id: string): SessionMeta[] {
    const lead = this.leadIdOf(id);
    if (!lead) return [];
    return [this.store.get(lead)!, ...this.children(lead)];
  }

  private findMember(fromId: string, target: string, among = this.teamOf(fromId)): SessionMeta {
    const team = among.filter((m) => m.id !== fromId);
    const t = target.trim().toLowerCase();
    const hit = team.find((m) => m.id === target) ?? team.find((m) => m.title.toLowerCase() === t)
      ?? team.find((m) => m.title.toLowerCase().includes(t) || (this.ref(m.id)?.role ?? '').toLowerCase().includes(t));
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
        const t = this.teamFor(id);
        if (!me || !lead || !t) return null;
        const r = this.ref(id);
        const manager = this.managerOf(id);
        return {
          id, name: me.title, isLead: lead === id, role: r?.role, task: lead === id ? t.goal : r?.task,
          leadName: this.store.get(lead)?.title, teamName: t.name, goal: t.goal,
          managerName: manager ? this.store.get(manager)?.title : undefined, managerIsLead: manager === lead,
          hasReports: this.reportsOf(id).length > 0,
        };
      },
      members: () => {
        const lead = this.leadIdOf(id);
        return this.teamOf(id).map((m): TeamMember => {
          const r = this.ref(m.id);
          return {
            id: m.id, name: m.title, agent: m.agent, isLead: m.id === lead, role: r?.role, task: r?.task, state: m.state, pending: m.pending,
            managerId: this.managerOf(m.id),
          };
        });
      },
      lastReply: (target) => this.lastReply(this.findMember(id, target).id),
      delegate: async (target, message, wait) => {
        const me = self()!;
        const mine = this.reportsOf(id);
        let to: SessionMeta;
        try { to = this.findMember(id, target, mine); } catch {
          const other = this.findMember(id, target);
          const boss = this.managerOf(other.id);
          throw new Error(boss && boss !== id
            ? `${other.title}는 ${this.store.get(boss)?.title ?? '다른 에이전트'} 아래에서 일합니다. 그 에이전트에게 맡기세요. 내가 바로 맡길 수 있는 팀원: ${mine.map((m) => m.title).join(', ') || '없음'}`
            : `${other.title}에게는 일을 맡길 수 없습니다. 내가 바로 맡길 수 있는 팀원: ${mine.map((m) => m.title).join(', ') || '없음'}`);
        }
        const ended = wait ? this.waitTurnEnd(to.id, WAIT_MS) : null;
        if (await this.send(to.id, message, [], { id, name: me.title }) === 'held') {
          this.reportTo.set(to.id, id);
          return `${to.title}는 오래 쉬고 있는 긴 대화라, 사용자가 확인한 뒤에 전달됩니다. 결과를 기다리지 말고 지금까지 한 일로 답하세요. 전달되어 끝나면 결과가 자동 보고됩니다.`;
        }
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
        const manager = this.managerOf(id);
        if (!manager) throw new Error('보고할 상위 에이전트가 없습니다');
        const name = this.store.get(manager)?.title ?? '상위 에이전트';
        if (await this.send(manager, message, [], { id, name: me.title }) === 'held') {
          return `${name}는 오래 쉬고 있는 긴 대화라, 보고는 사용자가 확인한 뒤에 전달됩니다. 답을 기다리지 말고 사용자에게 바로 정리해 답하세요.`;
        }
        return `${name}에게 보고했습니다.`;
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
    this.send(leadId, body, [], { id: subId, name: sub.title }, { labeled: true }).catch(() => {});
  }

  /** forward a member's latest reply to another session (manual bridge from the team view) */
  async forward(fromId: string, toId: string) {
    const from = this.store.get(fromId);
    if (!from || !this.store.get(toId)) throw new Error('no such session');
    const text = this.lastReply(fromId);
    if (!text) throw new Error('전달할 답변이 없습니다');
    // the user forwards it by hand: no need to ask again
    await this.send(toId, `[${from.title}의 결과]\n\n${text}`, [], { id: fromId, name: from.title }, { labeled: true, force: true });
  }

  private notifyTeamChange(ids: Iterable<string | undefined>) {
    for (const id of new Set(ids)) if (id) this.runtimes.get(id)?.teamChanged?.();
  }

  private putTeam(t: Team, touched: Iterable<string | null | undefined> = []) {
    t.updatedAt = Date.now();
    this.store.putTeam(t);
    this.broadcast({ t: 'team', team: t });
    this.notifyTeamChange([t.leadId ?? undefined, ...t.members.map((m) => m.sessionId), ...[...touched].map((x) => x ?? undefined)]);
  }

  private assertFree(sessionId: string, teamId: string) {
    if (!this.store.get(sessionId)) throw new Error('세션이 없습니다');
    const other = this.teamFor(sessionId);
    if (other && other.id !== teamId) throw new Error(`이미 다른 팀('${other.name}')에 속한 세션입니다. 그 팀에서 먼저 빼 주세요.`);
  }

  createTeam(p: { name?: string; goal?: string; leadId?: string | null }): Team {
    const now = Date.now();
    const t: Team = {
      id: randomUUID(), name: (p.name ?? '').trim().slice(0, 80) || '새 팀', goal: p.goal?.trim().slice(0, 4000) || undefined,
      leadId: null, members: [], createdAt: now, updatedAt: now,
    };
    if (p.leadId) { this.assertFree(p.leadId, t.id); t.leadId = p.leadId; }
    this.putTeam(t);
    return t;
  }

  updateTeam(teamId: string, p: { name?: string; goal?: string; leadId?: string | null }): Team {
    const t = this.store.team(teamId);
    if (!t) throw new Error('팀이 없습니다');
    const touched: (string | null)[] = [];
    if (typeof p.name === 'string' && p.name.trim()) t.name = p.name.trim().slice(0, 80);
    if (typeof p.goal === 'string') t.goal = p.goal.trim().slice(0, 4000) || undefined;
    if (p.leadId !== undefined && p.leadId !== t.leadId) {
      touched.push(t.leadId);
      if (p.leadId) {
        this.assertFree(p.leadId, t.id);
        // a sub-agent promoted to lead stops being a sub-agent; the old lead steps down to the canvas edge
        t.members = t.members.filter((m) => m.sessionId !== p.leadId);
        for (const m of t.members) if (m.parentId === p.leadId) delete m.parentId;
      }
      t.leadId = p.leadId || null;
    }
    this.putTeam(t, touched);
    return t;
  }

  removeTeam(teamId: string) {
    const t = this.store.team(teamId);
    if (!t) return;
    const ids = [t.leadId ?? undefined, ...t.members.map((m) => m.sessionId)];
    for (const m of t.members) this.reportTo.delete(m.sessionId);
    this.store.removeTeam(teamId);
    this.broadcast({ t: 'team_removed', teamId });
    this.notifyTeamChange(ids);
  }

  /** add a sub-agent, or change its role/task when it is already one */
  setMember(teamId: string, sessionId: string, p: { role?: string; task?: string; start?: boolean; parentId?: string | null }) {
    const t = this.store.team(teamId);
    if (!t) throw new Error('팀이 없습니다');
    if (t.leadId === sessionId) throw new Error('메인 에이전트는 서브에이전트가 될 수 없습니다');
    this.assertFree(sessionId, teamId);
    let parent: string | undefined;
    if (p.parentId !== undefined) {
      parent = p.parentId && p.parentId !== t.leadId ? p.parentId : undefined;
      if (parent) {
        if (parent === sessionId) throw new Error('자기 자신 아래에 둘 수 없습니다');
        if (!t.members.some((m) => m.sessionId === parent)) throw new Error('상위 에이전트가 이 팀에 없습니다');
        // no loops: the new parent must not already work under this session
        for (let cur: string | undefined = parent, n = 0; cur && n < 50; n++) {
          if (cur === sessionId) throw new Error('자기 아래에 있는 에이전트 밑으로는 옮길 수 없습니다');
          cur = t.members.find((m) => m.sessionId === cur)?.parentId;
        }
      }
    }
    let ref = t.members.find((m) => m.sessionId === sessionId);
    if (!ref) { ref = { sessionId }; t.members.push(ref); }
    if (p.parentId !== undefined) { if (parent) ref.parentId = parent; else delete ref.parentId; }
    if (typeof p.role === 'string') ref.role = p.role.trim().slice(0, 60) || undefined;
    if (typeof p.task === 'string') ref.task = p.task.trim().slice(0, 4000) || undefined;
    this.putTeam(t);
    if (p.start && ref.task) this.startTask(t, sessionId);
    return t;
  }

  removeMember(teamId: string, sessionId: string) {
    const t = this.store.team(teamId);
    if (!t) throw new Error('팀이 없습니다');
    const gone = t.members.find((m) => m.sessionId === sessionId);
    t.members = t.members.filter((m) => m.sessionId !== sessionId);
    // whoever worked under it moves up one level
    for (const m of t.members) if (m.parentId === sessionId) { if (gone?.parentId) m.parentId = gone.parentId; else delete m.parentId; }
    this.reportTo.delete(sessionId);
    this.putTeam(t, [sessionId]);
    return t;
  }

  /** hand a sub-agent its task as its next message */
  private startTask(t: Team, sessionId: string) {
    const me = this.store.get(sessionId);
    const ref = t.members.find((m) => m.sessionId === sessionId);
    if (!me || !ref?.task) return;
    const bossId = this.managerOf(sessionId) ?? t.leadId;
    const boss = bossId ? this.store.get(bossId) : undefined;
    const where = !boss ? '' : bossId === t.leadId ? `(메인 에이전트 '${boss.title}')` : `(상위 에이전트 '${boss.title}' 아래)`;
    const text = `[AgentDeck 팀] 당신은 '${t.name}' 팀${where}의 서브에이전트 '${me.title}'입니다.`
      + (ref.role ? ` 역할: ${ref.role}.` : '') + `\n\n${ref.task}`;
    if (boss) this.reportTo.set(sessionId, boss.id);
    this.send(sessionId, text, [], boss ? { id: boss.id, name: boss.title } : undefined).catch((e) =>
      this.emit(sessionId, { kind: 'info', level: 'error', text: `시작하지 못했습니다: ${e?.message ?? e}` }));
  }

  private emit(id: string, body: EventBody, external = false) {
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
    if (external) {
      // imported from a transcript: no notifications, no team hand-offs
    } else if (body.kind === 'permission_request') {
      patch.pending = (meta.pending ?? 0) + 1;
      const what = body.type === 'question' ? '질문에 답해 주세요' : body.type === 'plan' ? '계획 승인을 기다립니다' : `${body.title}${body.detail ? '\n' + body.detail.slice(0, 120) : ''}`;
      this.notifier.notify(meta, `${meta.agent === 'claude' ? 'Claude' : 'Codex'} · ${meta.title}`, what, 'approval');
    } else if (body.kind === 'permission_resolved') {
      patch.pending = Math.max(0, (meta.pending ?? 0) - 1);
    } else if (body.kind === 'turn_end') {
      patch.unread = true;
      patch.pending = 0;
      const msg = body.status === 'completed' ? '작업을 마쳤습니다' : body.status === 'interrupted' ? '중단되었습니다' : `실패: ${body.error ?? ''}`;
      const lastText = [...this.store.events(id)].reverse().find((e) => e.kind === 'assistant_message') as any;
      const inTeam = !!this.managerOf(id);
      const kind: NotifyKind = body.status === 'failed' ? 'error' : inTeam ? 'team' : 'done';
      this.notifier.notify(meta, `${meta.agent === 'claude' ? 'Claude' : 'Codex'} · ${meta.title}`,
        body.status === 'completed' && lastText ? String(lastText.text).slice(0, 160) : msg, kind);
    }
    this.update(id, patch);

    if (body.kind === 'turn_end' && !external) {
      this.markOwn(id, 3000);
      if (this.reloadAfterTurn.delete(id)) setTimeout(() => this.reloadNow(id), 0);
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
    const team = req.teamId ? this.store.team(req.teamId) : undefined;
    if (req.teamId && !team) throw new Error('팀이 없습니다');
    if (team && req.parentId && req.parentId !== team.leadId && !team.members.some((m) => m.sessionId === req.parentId)) throw new Error('상위 에이전트가 이 팀에 없습니다');
    const info = await driver.info();
    const now = Date.now();
    const meta: SessionMeta = {
      id: randomUUID(),
      agent: req.agent,
      title: req.title || (req.prompt ? req.prompt.replace(/\s+/g, ' ').slice(0, 60) : req.resumeId ? '이어온 세션' : '새 세션'),
      cwd: req.cwd,
      model: req.model || undefined,
      effort: req.effort || undefined,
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
    this.resetSync(meta.id);
    // a sub-agent created with a task starts on it right away
    if (team) this.setMember(team.id, meta.id, { role: req.role, task: req.task, parentId: req.parentId ?? null, start: !req.prompt && req.start !== false });
    const prompt = req.prompt;
    if (prompt || req.images?.length) {
      // do not wait for the turn: a turn can sit on an approval for hours
      this.send(meta.id, prompt ?? '', req.images ?? []).catch((e) =>
        this.emit(meta.id, { kind: 'info', level: 'error', text: `시작하지 못했습니다: ${e?.message ?? e}` }));
    }
    return this.store.get(meta.id)!;
  }

  /**
   * Context size when a message from another agent should wait for the user: the conversation is long and
   * idle past the prompt cache, so taking the message means reading all of it again at full price.
   */
  private coldContext(meta: SessionMeta): number | null {
    if (meta.state === 'running' || meta.state === 'waiting') return null;
    const ctx = meta.usage?.contextTokens ?? 0;
    if (ctx < HOLD_MIN_CONTEXT) return null;
    const evs = this.store.events(meta.id);
    const last = evs.length ? evs[evs.length - 1].ts : meta.updatedAt;
    return Date.now() - last > HOLD_IDLE_MS ? ctx : null;
  }

  /** let a held message through, or drop it */
  async releaseHeld(id: string, heldId: string, deliver: boolean) {
    const meta = this.store.get(id);
    const h = meta?.held?.find((x) => x.id === heldId);
    if (!meta || !h) throw new Error('보류된 메시지가 없습니다');
    this.update(id, { held: meta.held!.filter((x) => x.id !== heldId) });
    if (deliver) await this.send(id, h.text, [], h.from, { force: true, labeled: h.labeled });
    else {
      this.emit(id, { kind: 'info', text: `${h.from.name}이(가) 보낸 메시지를 버렸습니다` });
      // nobody is waiting for a reply that will not come
      if (this.reportTo.get(id) === h.from.id) this.reportTo.delete(id);
    }
  }

  async send(id: string, text: string, imageIds: string[], from?: { id: string; name: string }, opts: { force?: boolean; labeled?: boolean } = {}): Promise<'sent' | 'held'> {
    const meta = this.store.get(id);
    if (!meta) throw new Error('no such session');
    if (from && !opts.force) {
      const ctx = this.coldContext(meta);
      if (ctx) {
        const held: HeldMessage = { id: randomUUID(), from, text, at: Date.now(), contextTokens: ctx, labeled: opts.labeled };
        this.update(id, { held: [...(meta.held ?? []), held] });
        this.emit(id, { kind: 'info', level: 'warn', text: `${from.name}이(가) 보낸 메시지를 보류했습니다. 이 대화(${Math.round(ctx / 1000)}k 토큰)는 한 시간 넘게 쉬어서, 받으면 처음부터 다시 읽습니다.` });
        console.log(`[team] held a message from ${from.name} to ${meta.title} (${Math.round(ctx / 1000)}k context, idle)`);
        return 'held';
      }
    }
    const images = imageIds.map((u) => this.resolveUpload(u)).filter((a): a is Attachment => !!a);
    const queued = meta.state === 'running' || meta.state === 'waiting';
    this.emit(id, { kind: 'user_message', text, images: imageIds.length ? imageIds : undefined, queued: queued || undefined, from });
    // the user talking to a sub-agent directly cancels a pending automatic report
    if (!from) this.reportTo.delete(id);
    if (meta.archived) this.update(id, { archived: false });
    this.markOwn(id);
    const rt = this.runtime(id);
    if (!from && !images.length && text.startsWith('/') && await this.slashCommand(id, rt, text)) return 'sent';
    rt.send(opts.labeled ? text : this.withSender(id, text, from), images).catch((e) => {
      this.emit(id, { kind: 'info', level: 'error', text: `전송 실패: ${e?.message ?? e}` });
      this.sinkFor(id).setState('error');
    });
    return 'sent';
  }

  /** "/model x" is handled here so the session's model stays in sync; other commands go to the agent */
  private async slashCommand(id: string, rt: AgentRuntime, text: string): Promise<boolean> {
    const m = text.trim().match(/^\/([\w:.-]+)\s*([\s\S]*)$/);
    if (!m) return false;
    const [, name, args] = m;
    if (name === 'model' && args.trim()) {
      await this.setModel(id, args.trim());
      this.emit(id, { kind: 'info', text: `모델을 ${args.trim()}(으)로 바꿨습니다` });
      return true;
    }
    try { return (await rt.command?.(name, args.trim())) ?? false; }
    catch (e: any) { this.emit(id, { kind: 'info', level: 'error', text: `/${name} 실패: ${e?.message ?? e}` }); return true; }
  }

  /** the "/" commands for the composer */
  async commands(id: string): Promise<SlashCommand[]> {
    const meta = this.store.get(id);
    if (!meta) throw new Error('no such session');
    const live = await (this.runtimes.get(id) as any)?.liveCommands?.();
    if (live?.length) return live;
    return (await this.drivers[meta.agent].commands?.(meta)) ?? [];
  }

  /** tell the agent who a team message is from; the user sees the sender in the UI already */
  private withSender(id: string, text: string, from?: { id: string; name: string }): string {
    if (!from) return text;
    const manager = this.managerOf(id);
    if (manager && from.id === manager) {
      const role = this.ref(id)?.role;
      const who = manager === this.leadIdOf(id) ? '메인 에이전트' : '상위 에이전트';
      return `[${who} '${from.name}'의 지시${role ? ` · 내 역할: ${role}` : ''}]\n\n${text}`;
    }
    if (this.managerOf(from.id) === id) return `[서브에이전트 '${from.name}'의 메시지]\n\n${text}`;
    return `['${from.name}'에서 온 메시지]\n\n${text}`;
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

  async setEffort(id: string, effort: string) {
    const rt = this.runtimes.get(id);
    if (rt) await rt.setEffort(effort); else this.update(id, { effort: effort || undefined });
  }

  markRead(id: string) {
    const m = this.store.get(id);
    if (m?.unread) this.update(id, { unread: false });
  }

  patch(id: string, p: { title?: string; archived?: boolean; pinned?: boolean; unread?: boolean }) {
    const clean: Partial<SessionMeta> = {};
    if (typeof p.title === 'string' && p.title.trim()) clean.title = p.title.trim().slice(0, 200);
    if (typeof p.archived === 'boolean') clean.archived = p.archived;
    if (typeof p.pinned === 'boolean') clean.pinned = p.pinned;
    if (typeof p.unread === 'boolean') clean.unread = p.unread;
    this.update(id, clean);
    if (p.archived) this.closeRuntime(id);
  }

  private closeRuntime(id: string) {
    const rt = this.runtimes.get(id);
    if (rt) { rt.close(); this.runtimes.delete(id); }
    this.live.delete(id);
  }

  remove(id: string) {
    const t = this.teamFor(id);
    if (t) {
      if (t.leadId === id) this.updateTeam(t.id, { leadId: null });
      else this.removeMember(t.id, id);
    }
    this.stopSync(id);
    this.closeRuntime(id);
    this.store.remove(id);
    this.broadcast({ t: 'session_removed', sessionId: id });
  }

  /** rebuild the timeline from the agent's own record (e.g. to pick up what happened in a terminal before syncing existed) */
  async reloadHistory(id: string) {
    const m = this.store.get(id);
    if (!m) throw new Error('no such session');
    if (!m.agentSessionId) throw new Error('아직 에이전트 기록이 없습니다');
    if (m.state === 'running' || m.state === 'waiting' || m.state === 'starting') throw new Error('작업 중에는 다시 불러올 수 없습니다');
    const d = this.drivers[m.agent];
    const hist = await d.loadHistory(m.agentSessionId, m.cwd);
    this.closeRuntime(id);
    this.store.resetEvents(id);
    for (const b of hist) this.store.append(id, b);
    this.store.append(id, { kind: 'info', text: `${m.agent === 'claude' ? 'Claude' : 'Codex'} 원본 기록에서 대화를 다시 불러왔습니다.` });
    const cur = d.readTranscript ? await d.readTranscript(m.agentSessionId, m.cwd).catch(() => null) : null;
    this.update(id, { syncCursor: cur?.cursor ?? m.syncCursor, updatedAt: Date.now() });
    this.resetSync(id);
    this.broadcast({ t: 'history', sessionId: id, events: this.store.events(id), live: [], reset: true }, id);
  }

  // ---------------- new CLI versions ----------------

  /** restart agent processes of this kind so they run the new binary: idle ones now, busy ones after their turn */
  reloadAgent(kind: AgentKind) {
    for (const [id] of this.runtimes) {
      const m = this.store.get(id);
      if (!m || m.agent !== kind) continue;
      if (m.state === 'running' || m.state === 'waiting' || m.state === 'starting') this.reloadAfterTurn.add(id);
      else this.closeRuntime(id);
    }
    this.maybeRestartDriver(kind);
  }

  private reloadNow(id: string) {
    const m = this.store.get(id);
    this.closeRuntime(id);
    if (m) this.maybeRestartDriver(m.agent);
  }

  private maybeRestartDriver(kind: AgentKind) {
    const busy = [...this.reloadAfterTurn].some((id) => this.store.get(id)?.agent === kind);
    if (!busy) this.drivers[kind].restart?.();
  }

  shutdown() {
    clearInterval(this.syncTimer);
    for (const [id] of this.runtimes) this.closeRuntime(id);
    this.store.flush();
  }
}
