// Preferences shared by every device, kept in <dataDir>/prefs.json.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NotifyKind, Prefs } from '../../shared/types.js';

export const DEFAULT_PREFS: Prefs = {
  defaults: {},
  notify: { approval: true, done: true, error: true, team: true, sound: true, quiet: { enabled: false, from: '23:00', to: '08:00' } },
};

export class PrefsStore {
  private file: string;
  value: Prefs;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'prefs.json');
    let saved: any = {};
    try { if (existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, 'utf8')); } catch { /* broken: defaults */ }
    this.value = merge(DEFAULT_PREFS, saved);
  }

  set(patch: Partial<Prefs>): Prefs {
    this.value = merge(this.value, patch);
    writeFileSync(this.file, JSON.stringify(this.value, null, 2), { mode: 0o600 });
    return this.value;
  }

  /** whether a notification of this kind should go out now */
  allows(kind: NotifyKind, now = new Date()): boolean {
    const n = this.value.notify;
    if (!n[kind]) return false;
    if (n.quiet.enabled && inQuiet(n.quiet.from, n.quiet.to, now, n.quiet.tz)) return false;
    return true;
  }
}

/** tz: minutes as from getTimezoneOffset() (UTC - local); without it the server's own clock */
export function inQuiet(from: string, to: string, now = new Date(), tz?: number): boolean {
  const m = (s: string) => { const [h, mm] = s.split(':').map((x) => parseInt(x, 10) || 0); return h * 60 + mm; };
  const t = tz == null ? now.getHours() * 60 + now.getMinutes()
    : (((now.getUTCHours() * 60 + now.getUTCMinutes() - tz) % 1440) + 1440) % 1440;
  const a = m(from), b = m(to);
  return a === b ? false : a < b ? t >= a && t < b : t >= a || t < b;
}

/** plain-object deep merge; arrays and scalars replace */
function merge<T>(base: T, patch: any): T {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return (patch === undefined ? base : patch) as T;
  const out: any = { ...(base as any) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' ? merge(out[k], v) : v;
  }
  return out;
}
