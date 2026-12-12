import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';

export interface Config {
  dataDir: string;
  host: string;
  port: number;
  /** login token; anyone who has it gets a shell on this machine as this user */
  token: string;
  /** directory the folder picker opens at and new sessions default to */
  defaultCwd: string;
  /** optional path to the user's own `claude` binary (else the SDK's bundled one) */
  claudeBin?: string;
  /** optional path to the user's own `codex` binary (else the pinned npm one) */
  codexBin?: string;
  vapid?: { publicKey: string; privateKey: string; subject: string };
}

function expand(p: string): string {
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
}

function portFree(port: number, host: string): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer();
    s.once('error', () => res(false));
    s.listen(port, host, () => s.close(() => res(true)));
  });
}

/** the first run on a shared server: 8787 may be someone else's AgentDeck, so take the next free one */
async function pickPort(host: string): Promise<number> {
  for (let p = 8787; p < 8807; p++) if (await portFree(p, host)) return p;
  for (let i = 0; i < 50; i++) { const p = 18000 + Math.floor(Math.random() * 2000); if (await portFree(p, host)) return p; }
  return 8787;
}

export async function loadConfig(): Promise<Config> {
  const dataDir = resolve(expand(process.env.AGENTDECK_HOME || '~/.agentdeck'));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'config.json');
  let saved: Partial<Config> = {};
  if (existsSync(file)) {
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* rewritten below */ }
  }
  // Only values that came from the file (plus a generated token) are written back:
  // environment overrides such as a temporary port must not stick.
  if (!saved.token && !process.env.AGENTDECK_TOKEN) saved.token = randomBytes(24).toString('base64url');
  if (!saved.port && !process.env.AGENTDECK_PORT) saved.port = await pickPort(process.env.AGENTDECK_HOST || saved.host || '127.0.0.1');
  const cfg: Config = {
    dataDir,
    host: process.env.AGENTDECK_HOST || saved.host || '127.0.0.1',
    port: Number(process.env.AGENTDECK_PORT || saved.port || 8787),
    token: process.env.AGENTDECK_TOKEN || saved.token!,
    defaultCwd: expand(process.env.AGENTDECK_CWD || saved.defaultCwd || homedir()),
    claudeBin: process.env.CLAUDE_BIN || saved.claudeBin,
    codexBin: process.env.CODEX_BIN || saved.codexBin,
    vapid: saved.vapid,
  };
  writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  return cfg;
}

/** Persist the VAPID keys without copying environment overrides into the file. */
export function saveConfig(cfg: Config) {
  const file = join(cfg.dataDir, 'config.json');
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* fresh */ }
  writeFileSync(file, JSON.stringify({ ...saved, vapid: cfg.vapid }, null, 2), { mode: 0o600 });
}
