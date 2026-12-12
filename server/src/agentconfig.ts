// Editing the agents' own settings on this server: Claude permission rules, CLAUDE.md / AGENTS.md, MCP servers.
// Everything is read from and written to the files the CLIs use, so a terminal session sees the same thing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentKind } from '../../shared/types.js';
import { run } from './bins.js';

const home = homedir();
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const claudeJson = () => (process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json'));
const codexDir = () => process.env.CODEX_HOME || join(home, '.codex');

function readJson(file: string): any {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw new Error(`${file}이(가) 올바른 JSON이 아닙니다. 직접 고친 뒤 다시 시도해 주세요`); }
}

function writeText(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// ---------- Claude permission rules (~/.claude/settings.json) ----------

export interface PermissionRules { allow: string[]; ask: string[]; deny: string[]; defaultMode?: string; file: string }

export function getPermissions(): PermissionRules {
  const file = join(claudeDir(), 'settings.json');
  const p = readJson(file).permissions ?? {};
  return { allow: p.allow ?? [], ask: p.ask ?? [], deny: p.deny ?? [], defaultMode: p.defaultMode, file };
}

export function setPermissions(r: { allow?: string[]; ask?: string[]; deny?: string[] }): PermissionRules {
  const file = join(claudeDir(), 'settings.json');
  const all = readJson(file);
  const clean = (l?: string[]) => [...new Set((l ?? []).map((x) => String(x).trim()).filter(Boolean))];
  all.permissions = { ...(all.permissions ?? {}), allow: clean(r.allow), ask: clean(r.ask), deny: clean(r.deny) };
  for (const k of ['allow', 'ask', 'deny'] as const) if (!all.permissions[k].length) delete all.permissions[k];
  writeText(file, JSON.stringify(all, null, 2) + '\n');
  return getPermissions();
}

// ---------- instruction files ----------

export function memoryPath(agent: AgentKind, scope: 'global' | 'project', cwd?: string): string {
  if (scope === 'project') {
    if (!cwd) throw new Error('프로젝트 폴더를 골라 주세요');
    return join(cwd, agent === 'claude' ? 'CLAUDE.md' : 'AGENTS.md');
  }
  return agent === 'claude' ? join(claudeDir(), 'CLAUDE.md') : join(codexDir(), 'AGENTS.md');
}

export function getMemory(agent: AgentKind, scope: 'global' | 'project', cwd?: string) {
  const path = memoryPath(agent, scope, cwd);
  return { path, exists: existsSync(path), content: existsSync(path) ? readFileSync(path, 'utf8') : '' };
}

export function setMemory(agent: AgentKind, scope: 'global' | 'project', content: string, cwd?: string) {
  const path = memoryPath(agent, scope, cwd);
  if (scope === 'project' && !existsSync(cwd!)) throw new Error(`폴더가 없습니다: ${cwd}`);
  writeText(path, content);
  return getMemory(agent, scope, cwd);
}

// ---------- MCP servers ----------

export interface McpEntry {
  name: string;
  enabled: boolean;
  type: 'stdio' | 'http' | 'sse' | string;
  /** the command line, or the URL */
  target: string;
}

export interface McpAdd { name: string; type: 'stdio' | 'http'; command?: string; url?: string; env?: string[] }

/** split a command line like a shell would for simple quoting */
function splitArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const validName = (n: string) => /^[\w.-]{1,64}$/.test(n);

export class McpManager {
  constructor(
    private dataDir: string,
    /** the claude / codex executables (codex may be a .js file) */
    private bins: { claude: () => string | null; codex: () => string | null },
    /** Codex: write a config value through its app-server */
    private codexWrite: (keyPath: string, value: unknown) => Promise<void>,
  ) {}

  /** Claude has no "disabled" switch for user servers: a disabled one is kept here and removed from Claude */
  private get stashFile() { return join(this.dataDir, 'mcp-disabled-claude.json'); }
  private stash(): Record<string, any> { try { return readJson(this.stashFile); } catch { return {}; } }
  private saveStash(s: Record<string, any>) { writeFileSync(this.stashFile, JSON.stringify(s, null, 2), { mode: 0o600 }); }

  private bin(agent: AgentKind) {
    const b = this.bins[agent]();
    if (!b) throw new Error(`${agent} CLI가 없습니다`);
    return b;
  }

  private async cli(agent: AgentKind, args: string[]) {
    const r = await run(this.bin(agent), args, { timeout: 60_000 });
    if (r.code !== 0) throw new Error(r.out.split('\n').filter((l) => l.trim() && !/^WARNING:/.test(l)).slice(-3).join('\n') || `${agent} mcp 실패`);
    return r.stdout;
  }

  async list(agent: AgentKind): Promise<McpEntry[]> {
    if (agent === 'claude') {
      const servers = readJson(claudeJson()).mcpServers ?? {};
      const fmt = (name: string, c: any, enabled: boolean): McpEntry => ({
        name, enabled, type: c.type ?? (c.url ? 'http' : 'stdio'),
        target: c.url ?? [c.command, ...(c.args ?? [])].filter(Boolean).join(' '),
      });
      return [
        ...Object.entries(servers).map(([n, c]) => fmt(n, c, true)),
        ...Object.entries(this.stash()).filter(([n]) => !servers[n]).map(([n, c]) => fmt(n, c, false)),
      ].sort((a, b) => a.name.localeCompare(b.name));
    }
    const out = await this.cli('codex', ['mcp', 'list', '--json']);
    const list = JSON.parse(out.slice(out.indexOf('['))) as any[];
    return list.map((s) => ({
      name: s.name, enabled: s.enabled !== false,
      type: s.transport?.type === 'stdio' ? 'stdio' : 'http',
      target: s.transport?.url ?? [s.transport?.command, ...(s.transport?.args ?? [])].filter(Boolean).join(' '),
    }));
  }

  async add(agent: AgentKind, a: McpAdd) {
    if (!validName(a.name)) throw new Error('이름은 영문, 숫자, - _ . 만 쓸 수 있습니다');
    const env = (a.env ?? []).map((x) => x.trim()).filter((x) => /^\w+=/.test(x));
    if (a.type === 'http') {
      if (!/^https?:\/\//.test(a.url ?? '')) throw new Error('URL은 http(s)://로 시작해야 합니다');
      await this.cli(agent, agent === 'claude'
        ? ['mcp', 'add-json', '-s', 'user', a.name, JSON.stringify({ type: 'http', url: a.url })]
        : ['mcp', 'add', a.name, '--url', a.url!]);
      return;
    }
    const [command, ...args] = splitArgs(a.command ?? '');
    if (!command) throw new Error('실행할 명령을 적어 주세요');
    if (agent === 'claude') {
      const envObj = Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
      await this.cli('claude', ['mcp', 'add-json', '-s', 'user', a.name, JSON.stringify({ type: 'stdio', command, args, ...(env.length ? { env: envObj } : {}) })]);
    } else {
      await this.cli('codex', ['mcp', 'add', a.name, ...env.flatMap((e) => ['--env', e]), '--', command, ...args]);
    }
  }

  async remove(agent: AgentKind, name: string) {
    if (agent === 'claude') {
      const st = this.stash();
      if (st[name] && !readJson(claudeJson()).mcpServers?.[name]) { delete st[name]; this.saveStash(st); return; }
      await this.cli('claude', ['mcp', 'remove', '-s', 'user', name]);
      return;
    }
    await this.cli('codex', ['mcp', 'remove', name]);
  }

  async setEnabled(agent: AgentKind, name: string, enabled: boolean) {
    if (agent === 'codex') { await this.codexWrite(`mcp_servers.${name}.enabled`, enabled); return; }
    const st = this.stash();
    if (enabled) {
      if (!st[name]) return;
      await this.cli('claude', ['mcp', 'add-json', '-s', 'user', name, JSON.stringify(st[name])]);
      delete st[name];
      this.saveStash(st);
    } else {
      const conf = readJson(claudeJson()).mcpServers?.[name];
      if (!conf) throw new Error(`${name} 서버를 찾지 못했습니다`);
      st[name] = conf;
      this.saveStash(st);
      await this.cli('claude', ['mcp', 'remove', '-s', 'user', name]);
    }
  }
}
