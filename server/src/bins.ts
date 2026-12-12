// Which claude / codex binary to run, and their versions.
// Candidates: the user's own install, a copy AgentDeck updated itself (~/.agentdeck/tools), and the copy
// bundled with AgentDeck. The newest wins; on a tie the user's own install, which updates itself.
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const req = createRequire(import.meta.url);

export interface BinChoice {
  /** undefined: let the SDK use its bundled binary */
  bin?: string;
  source: 'config' | 'system' | 'managed' | 'bundled' | 'missing';
  version?: string;
}

export function run(cmd: string, args: string[], opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; out: string; stdout: string }> {
  return new Promise((resolve) => {
    const isJs = cmd.endsWith('.js') || cmd.endsWith('.mjs');
    execFile(isJs ? process.execPath : cmd, isJs ? [cmd, ...args] : args,
      { cwd: opts.cwd, timeout: opts.timeout ?? 15000, maxBuffer: 8 * 1024 * 1024, env: opts.env ?? process.env },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
        resolve({ code, out: `${stdout ?? ''}${stderr ?? ''}`.trim(), stdout: String(stdout ?? '') });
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

// ---------- copies AgentDeck installs itself, with npm, into <dataDir>/tools ----------

let toolsDir = join(process.env.AGENTDECK_HOME || join(home, '.agentdeck'), 'tools');
export function setToolsDir(dataDir: string) { toolsDir = join(dataDir, 'tools'); }

const managedPaths = {
  claude: () => join(toolsDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
  codex: () => join(toolsDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
};
const managedPkg = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' } as const;

function managedVersion(kind: 'claude' | 'codex'): string | undefined {
  if (!existsSync(managedPaths[kind]())) return undefined;
  try { return JSON.parse(readFileSync(join(toolsDir, 'node_modules', ...managedPkg[kind].split('/'), 'package.json'), 'utf8')).version; } catch { return undefined; }
}

export function npmBin(): string | null {
  return which(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.volta', 'bin')]);
}

/** install the newest claude / codex into <dataDir>/tools; returns npm's output */
export async function installManaged(kind: 'claude' | 'codex'): Promise<string> {
  const npm = npmBin();
  if (!npm) throw new Error('npm을 찾지 못했습니다. Node.js를 설치하면 여기서 업데이트할 수 있습니다');
  mkdirSync(toolsDir, { recursive: true });
  const pj = join(toolsDir, 'package.json');
  if (!existsSync(pj)) writeFileSync(pj, JSON.stringify({ name: 'agentdeck-tools', private: true }, null, 2));
  const r = await run(npm, ['install', `${managedPkg[kind]}@latest`, '--no-audit', '--no-fund', '--loglevel=error'], { cwd: toolsDir, timeout: 10 * 60_000 });
  if (r.code !== 0) throw new Error(r.out || `npm install ${managedPkg[kind]} 실패`);
  if (kind === 'claude' && !(await versionOf(managedPaths.claude()))) throw new Error('설치한 claude가 실행되지 않습니다');
  return r.out || `${managedPkg[kind]}@${managedVersion(kind)} 설치됨`;
}

// the Mac app does not ship the per-platform agent binaries
const noBundled = !!process.env.AGENTDECK_DESKTOP;

/** newest of the candidates; the order breaks ties (earlier wins) */
function newest(cands: (BinChoice | null)[]): BinChoice | null {
  let best: BinChoice | null = null;
  for (const c of cands) if (c?.version && (!best || cmpVer(c.version, best.version) > 0)) best = c;
  return best;
}

export async function pickClaude(configured?: string): Promise<BinChoice> {
  if (configured) return { bin: configured, source: 'config', version: await versionOf(configured) };
  const sys = which('claude', [join(home, '.local', 'bin'), join(home, '.claude', 'local')]);
  const managed = managedVersion('claude') ? managedPaths.claude() : null;
  return newest([
    sys ? { bin: sys, source: 'system', version: await versionOf(sys) } : null,
    managed ? { bin: managed, source: 'managed', version: managedVersion('claude') } : null,
    noBundled ? null : { source: 'bundled', version: bundledClaudeVersion() },
  ]) ?? (noBundled ? { bin: '/nonexistent/claude', source: 'missing' } : { source: 'bundled', version: bundledClaudeVersion() });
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
  const managed = managedVersion('codex') ? managedPaths.codex() : null;
  return newest([
    sys && !isBundled(sys) ? { bin: sys, source: 'system', version: await versionOf(sys) } : null,
    managed ? { bin: managed, source: 'managed', version: managedVersion('codex') } : null,
    noBundled ? null : { bin: bundledBin ?? 'codex', source: 'bundled', version: bundled },
  ]) ?? (noBundled ? { bin: '/nonexistent/codex', source: 'missing' } : { bin: bundledBin ?? 'codex', source: 'bundled', version: bundled });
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

/** the native claude binary inside the Agent SDK's platform package (for `claude auth …`) */
export function bundledClaudeExe(): string | null {
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  for (const name of [base, `${base}-musl`]) {
    try {
      const dir = dirname(req.resolve(`${name}/package.json`));
      const exe = join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
      if (existsSync(exe)) return exe;
    } catch { /* not installed */ }
  }
  return null;
}

export function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}
