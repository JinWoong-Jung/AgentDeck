import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EventBody, SessionMeta, Team, TimelineEvent } from '../../shared/types.js';

/**
 * Plain-file persistence:
 *   sessions.json          – metadata for every session
 *   teams.json             – teams (a lead and its sub-agents)
 *   events/<id>.jsonl      – append-only timeline per session
 * No database, so the data stays readable and easy to back up.
 */
export class Store {
  private sessions = new Map<string, SessionMeta>();
  private teams = new Map<string, Team>();
  private teamsFile: string;
  private seqs = new Map<string, number>();
  private cache = new Map<string, TimelineEvent[]>();
  private saveTimer: NodeJS.Timeout | null = null;
  private eventsDir: string;
  private sessionsFile: string;

  constructor(private dir: string) {
    this.eventsDir = join(dir, 'events');
    this.sessionsFile = join(dir, 'sessions.json');
    this.teamsFile = join(dir, 'teams.json');
    mkdirSync(this.eventsDir, { recursive: true });
    if (existsSync(this.sessionsFile)) {
      try {
        const list = JSON.parse(readFileSync(this.sessionsFile, 'utf8')) as SessionMeta[];
        for (const s of list) this.sessions.set(s.id, s);
      } catch (e) {
        console.error('[store] could not read sessions.json:', e);
      }
    }
    if (existsSync(this.teamsFile)) {
      try {
        for (const t of JSON.parse(readFileSync(this.teamsFile, 'utf8')) as Team[]) this.teams.set(t.id, t);
      } catch (e) {
        console.error('[store] could not read teams.json:', e);
      }
    } else {
      this.migrateTeams();
    }
  }

  /** before teams had their own page, a sub-agent pointed at its lead with parentId */
  private migrateTeams() {
    const legacy = [...this.sessions.values()] as Array<SessionMeta & { parentId?: string; role?: string; task?: string }>;
    const leads = new Map<string, Team>();
    for (const s of legacy) {
      if (!s.parentId || !this.sessions.has(s.parentId)) continue;
      const lead = this.sessions.get(s.parentId)! as SessionMeta & { task?: string };
      let t = leads.get(lead.id);
      if (!t) {
        const now = Date.now();
        t = { id: randomUUID(), name: `${lead.title} 팀`, goal: lead.task, leadId: lead.id, members: [], createdAt: now, updatedAt: now };
        leads.set(lead.id, t);
      }
      t.members.push({ sessionId: s.id, role: s.role, task: s.task });
    }
    for (const s of legacy) { delete s.parentId; delete s.role; delete s.task; }
    for (const t of leads.values()) this.teams.set(t.id, t);
    this.flush();
  }

  teamList(): Team[] {
    return [...this.teams.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  team(id: string) { return this.teams.get(id); }

  putTeam(t: Team) {
    this.teams.set(t.id, t);
    this.scheduleSave();
  }

  removeTeam(id: string) {
    this.teams.delete(id);
    this.scheduleSave();
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string) { return this.sessions.get(id); }

  put(meta: SessionMeta) {
    this.sessions.set(meta.id, meta);
    this.scheduleSave();
  }

  remove(id: string) {
    this.sessions.delete(id);
    this.cache.delete(id);
    this.seqs.delete(id);
    rmSync(join(this.eventsDir, `${id}.jsonl`), { force: true });
    this.scheduleSave();
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 300);
  }

  flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const tmp = this.sessionsFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.list(), null, 1), { mode: 0o600 });
    renameSync(tmp, this.sessionsFile);
    const ttmp = this.teamsFile + '.tmp';
    writeFileSync(ttmp, JSON.stringify(this.teamList(), null, 1), { mode: 0o600 });
    renameSync(ttmp, this.teamsFile);
  }

  events(id: string): TimelineEvent[] {
    let ev = this.cache.get(id);
    if (ev) return ev;
    ev = [];
    const f = join(this.eventsDir, `${id}.jsonl`);
    if (existsSync(f)) {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line) continue;
        try { ev.push(JSON.parse(line)); } catch { /* skip torn line */ }
      }
    }
    this.cache.set(id, ev);
    this.seqs.set(id, ev.length ? ev[ev.length - 1].seq : 0);
    return ev;
  }

  /** drop the timeline (seq numbers keep counting up, so clients never see an old number again) */
  resetEvents(id: string) {
    this.events(id);
    this.cache.set(id, []);
    rmSync(join(this.eventsDir, `${id}.jsonl`), { force: true });
  }

  append(id: string, body: EventBody): TimelineEvent {
    const list = this.events(id);
    const seq = (this.seqs.get(id) ?? 0) + 1;
    this.seqs.set(id, seq);
    const ev = { ...body, seq, ts: Date.now() } as TimelineEvent;
    list.push(ev);
    appendFileSync(join(this.eventsDir, `${id}.jsonl`), JSON.stringify(ev) + '\n', { mode: 0o600 });
    // keep memory bounded for very long sessions; disk keeps everything
    if (list.length > 20000) this.cache.delete(id);
    return ev;
  }
}
