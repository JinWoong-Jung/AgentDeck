// Which claude / codex binary to run, and their versions.
// The user's own install (which updates itself or with npm) is preferred when it is at least as new as
// the copy bundled with AgentDeck, so a CLI update on the server takes effect without updating AgentDeck.
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const req = createRequire(import.meta.url);

export interface BinChoice {
  /** undefined: let the SDK use its bundled binary */
  bin?: string;
  source: 'config' | 'system' | 'bundled';
  version?: string;
}

export function run(cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const isJs = cmd.endsWith('.js') || cmd.endsWith('.mjs');
    execFile(isJs ? process.execPath : cmd, isJs ? [cmd, ...args] : args,
      { cwd: opts.cwd, timeout: opts.timeout ?? 15000, maxBuffer: 8 * 1024 * 1024, env: process.env },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
        resolve({ code, out: `${stdout ?? ''}${stderr ?? ''}`.trim() });
      });
  });
}

export function which(name: string, extra: string[] = []): string | null {
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...extra].filter(Boolean);
  for (const d of dirs) {
    const p = join(d, name);
    try { accessSync(p, constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

export async function versionOf(bin: string): Promise<string | undefined> {
  const r = await run(bin, ['--version'], { timeout: 10000 });
  return r.code === 0 ? r.out.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] : undefined;
}

/** -1 / 0 / 1 for dotted numeric versions */
export function cmpVer(a?: string, b?: string): number {
  const pa = (a ?? '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = (b ?? '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** a dependency's package.json, also for packages whose "exports" hide it */
function pkgJson(name: string): any {
  let file: string | null = null;
  try { file = req.resolve(`${name}/package.json`); } catch {
    try {
      let dir = dirname(req.resolve(name));
      while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir);
      file = join(dir, 'package.json');
    } catch { /* not installed */ }
  }
  try { return file ? JSON.parse(readFileSync(file, 'utf8')) : null; } catch { return null; }
}

export function bundledClaudeVersion(): string | undefined {
  return pkgJson('@anthropic-ai/claude-agent-sdk')?.claudeCodeVersion;
}

export function bundledCodexBin(): string | null {
  try {
    const bin = join(dirname(req.resolve('@openai/codex/package.json')), 'bin', 'codex.js');
    return existsSync(bin) ? bin : null;
  } catch { return null; }
}

export function bundledCodexVersion(): string | undefined {
  return pkgJson('@openai/codex')?.version;
}

const home = homedir();

export async function pickClaude(configured?: string): Promise<BinChoice> {
  if (configured) return { bin: configured, source: 'config', version: await versionOf(configured) };
  const bundled = bundledClaudeVersion();
  const sys = which('claude', [join(home, '.local', 'bin'), join(home, '.claude', 'local')]);
  if (sys) {
    const v = await versionOf(sys);
    if (v && (!bundled || cmpVer(v, bundled) >= 0)) return { bin: sys, source: 'system', version: v };
  }
  return { source: 'bundled', version: bundled };
}

export async function pickCodex(configured?: string): Promise<BinChoice> {
  if (configured) return { bin: configured, source: 'config', version: await versionOf(configured) };
  const bundledBin = bundledCodexBin();
  const bundled = bundledCodexVersion();
  const sys = which('codex', [join(home, '.local', 'bin')]);
  // our own node_modules/.bin/codex is the bundled one, not the user's
  const isBundled = (p: string) => {
    try { return !!bundledBin && realpathSync(p).startsWith(realpathSync(dirname(dirname(bundledBin)))); } catch { return false; }
  };
  if (sys && !isBundled(sys)) {
    const v = await versionOf(sys);
    if (v && (!bundled || cmpVer(v, bundled) >= 0)) return { bin: sys, source: 'system', version: v };
  }
  return { bin: bundledBin ?? 'codex', source: 'bundled', version: bundled };
}

/** newest version published to npm (null when offline) */
export async function npmLatest(pkg: string): Promise<string | undefined> {
  try {
    const r = await fetch(`https://registry.npmjs.org/${pkg}/latest`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return undefined;
    return (await r.json() as any).version;
  } catch { return undefined; }
}

/** a global npm install, which `npm i -g` can update */
export function isNpmGlobal(bin: string): boolean {
  try { return realpathSync(bin).includes(join('node_modules', '@openai', 'codex')) || realpathSync(bin).includes(join('node_modules', '@anthropic-ai', 'claude-code')); } catch { return false; }
}
