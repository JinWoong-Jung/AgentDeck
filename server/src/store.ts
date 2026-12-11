import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { EventBody, SessionMeta, TimelineEvent } from '../../shared/types.js';

/**
 * Plain-file persistence:
 *   sessions.json          – metadata for every session
 *   events/<id>.jsonl      – append-only timeline per session
 * No database, so the data stays readable and easy to back up.
 */
export class Store {
  private sessions = new Map<string, SessionMeta>();
  private seqs = new Map<string, number>();
  private cache = new Map<string, TimelineEvent[]>();
  private saveTimer: NodeJS.Timeout | null = null;
  private eventsDir: string;
  private sessionsFile: string;

  constructor(private dir: string) {
    this.eventsDir = join(dir, 'events');
    this.sessionsFile = join(dir, 'sessions.json');
    mkdirSync(this.eventsDir, { recursive: true });
    if (existsSync(this.sessionsFile)) {
      try {
        const list = JSON.parse(readFileSync(this.sessionsFile, 'utf8')) as SessionMeta[];
        for (const s of list) this.sessions.set(s.id, s);
      } catch (e) {
        console.error('[store] could not read sessions.json:', e);
      }
    }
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
