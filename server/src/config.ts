import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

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

export function loadConfig(): Config {
  const dataDir = resolve(expand(process.env.AGENTDECK_HOME || '~/.agentdeck'));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'config.json');
  let saved: Partial<Config> = {};
  if (existsSync(file)) {
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* rewritten below */ }
  }
  const cfg: Config = {
    dataDir,
    host: process.env.AGENTDECK_HOST || saved.host || '127.0.0.1',
    port: Number(process.env.AGENTDECK_PORT || saved.port || 8787),
    token: process.env.AGENTDECK_TOKEN || saved.token || randomBytes(24).toString('base64url'),
    defaultCwd: expand(process.env.AGENTDECK_CWD || saved.defaultCwd || homedir()),
    claudeBin: process.env.CLAUDE_BIN || saved.claudeBin,
    codexBin: process.env.CODEX_BIN || saved.codexBin,
    vapid: saved.vapid,
  };
  const { dataDir: _d, ...persist } = cfg;
  writeFileSync(file, JSON.stringify(persist, null, 2), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  return cfg;
}

export function saveConfig(cfg: Config) {
  const { dataDir: _d, ...persist } = cfg;
  writeFileSync(join(cfg.dataDir, 'config.json'), JSON.stringify(persist, null, 2), { mode: 0o600 });
}
