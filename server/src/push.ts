import webpush from 'web-push';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NotifyKind, SessionMeta } from '../../shared/types.js';
import { type Config, saveConfig } from './config.js';
import type { Notifier } from './sessions.js';

/**
 * Web Push so the phone gets "needs approval" / "done" even with the app closed.
 * Works on Android Chrome and on iOS 16.4+ once the site is added to the Home Screen.
 * Needs HTTPS — `tailscale serve` provides it.
 */
export class Push implements Notifier {
  private subs: webpush.PushSubscription[] = [];
  private file: string;
  /** returns true when someone is looking at this session right now */
  isWatched: (sessionId: string) => boolean = () => false;

  constructor(private cfg: Config) {
    if (!cfg.vapid) {
      const k = webpush.generateVAPIDKeys();
      cfg.vapid = { publicKey: k.publicKey, privateKey: k.privateKey, subject: 'mailto:agentdeck@localhost' };
      saveConfig(cfg);
    }
    webpush.setVapidDetails(cfg.vapid.subject, cfg.vapid.publicKey, cfg.vapid.privateKey);
    this.file = join(cfg.dataDir, 'push-subscriptions.json');
    if (existsSync(this.file)) {
      try { this.subs = JSON.parse(readFileSync(this.file, 'utf8')); } catch { this.subs = []; }
    }
  }

  get publicKey() { return this.cfg.vapid!.publicKey; }

  subscribe(sub: webpush.PushSubscription) {
    if (!sub?.endpoint) throw new Error('invalid subscription');
    this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint);
    this.subs.push(sub);
    this.save();
  }

  unsubscribe(endpoint: string) {
    this.subs = this.subs.filter((s) => s.endpoint !== endpoint);
    this.save();
  }

  private save() { writeFileSync(this.file, JSON.stringify(this.subs), { mode: 0o600 }); }

  /** which kinds of notifications the user wants, and when */
  allows?: (kind: NotifyKind) => boolean;

  notify(session: SessionMeta, title: string, body: string, kind?: NotifyKind) {
    if (!this.subs.length || this.isWatched(session.id)) return;
    if (kind && this.allows && !this.allows(kind)) return;
    const payload = JSON.stringify({ title, body, sessionId: session.id, tag: session.id });
    for (const sub of [...this.subs]) {
      webpush.sendNotification(sub, payload, { TTL: 3600 }).catch((e: any) => {
        if (e?.statusCode === 404 || e?.statusCode === 410) this.unsubscribe(sub.endpoint);
        else console.error('[push] send failed:', e?.statusCode ?? e?.message);
      });
    }
  }
}
