// Editing the agents' own settings on this server: Claude permission rules, CLAUDE.md / AGENTS.md, MCP servers.
// Everything is read from and written to the files the CLIs use, so a terminal session sees the same thing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentKind, McpAddReq, McpAuthFlow, McpEntry } from '../../shared/types.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

type McpAdd = McpAddReq;

/** split a command line like a shell would for simple quoting */
function splitArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const validName = (n: string) => /^[\w.-]{1,64}$/.test(n);

/** the token of the GitHub CLI's sign-in on this server, if any */
async function ghToken(): Promise<string> {
  const r = await run('gh', ['auth', 'token'], { timeout: 15_000 });
  const t = r.stdout.trim();
  if (r.code !== 0 || !t) throw new Error('이 서버의 gh에 로그인되어 있지 않습니다');
  return t;
}

/** whether gh is signed in on this server, and as whom (the token itself never leaves the server) */
export async function ghStatus(): Promise<{ available: boolean; user?: string }> {
  const r = await run('gh', ['auth', 'status', '--hostname', 'github.com'], { timeout: 15_000 });
  if (r.code !== 0) return { available: false };
  return { available: true, user: r.out.match(/account\s+([\w-]+)/)?.[1] ?? r.out.match(/as\s+([\w-]+)/)?.[1] };
}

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
    return list.map((s): McpEntry => ({
      name: s.name, enabled: s.enabled !== false,
      type: s.transport?.type === 'stdio' ? 'stdio' : 'http',
      target: s.transport?.url ?? [s.transport?.command, ...(s.transport?.args ?? [])].filter(Boolean).join(' '),
      auth: s.auth_status === 'o_auth' ? 'ok' : s.auth_status === 'not_logged_in' ? 'needed' : undefined,
    }));
  }

  async add(agent: AgentKind, a: McpAdd) {
    if (!validName(a.name)) throw new Error('이름은 영문, 숫자, - _ . 만 쓸 수 있습니다');
    const env = (a.env ?? []).map((x) => x.trim()).filter((x) => /^\w+=/.test(x));
    if (a.type === 'http') {
      if (!/^https?:\/\//.test(a.url ?? '')) throw new Error('URL은 http(s)://로 시작해야 합니다');
      const clientId = a.clientId?.trim(), secret = a.clientSecret?.trim();
      const port = a.callbackPort && Number.isInteger(a.callbackPort) && a.callbackPort > 1023 && a.callbackPort < 65536 ? a.callbackPort : undefined;
      const token = a.tokenFromGh ? await ghToken() : a.token?.trim();
      if (token !== undefined) {
        if (!/^[\w.~+/=-]{8,}$/.test(token)) throw new Error('토큰 형식이 올바르지 않습니다');
        const headers = { Authorization: `Bearer ${token}` };
        if (agent === 'claude') await this.cli('claude', ['mcp', 'add-json', '-s', 'user', a.name, JSON.stringify({ type: 'http', url: a.url, headers })]);
        else await this.codexWrite(`mcp_servers.${a.name}`, { url: a.url, http_headers: headers });
        return;
      }
      if (agent === 'claude') {
        if (clientId) {
          // the secret goes to Claude's credential store, not to ~/.claude.json
          const r = await run(this.bin('claude'), ['mcp', 'add', '-s', 'user', '-t', 'http', '--client-id', clientId, ...(secret ? ['--client-secret'] : []),
            ...(port ? ['--callback-port', String(port)] : []), a.name, a.url!],
            { timeout: 60_000, env: { ...process.env, ...(secret ? { MCP_CLIENT_SECRET: secret } : {}) } });
          if (r.code !== 0) throw new Error(r.out.split('\n').filter(Boolean).slice(-3).join('\n') || 'claude mcp add 실패');
        } else {
          await this.cli('claude', ['mcp', 'add-json', '-s', 'user', a.name, JSON.stringify({ type: 'http', url: a.url })]);
        }
      } else {
        await this.codexAddUrl(a.name, a.url!, clientId, secret);
      }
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

  /** `codex mcp add --url` signs in right after adding and waits for a browser: stop it once the server is saved */
  private codexAddUrl(name: string, url: string, clientId?: string, secret?: string): Promise<void> {
    const bin = this.bin('codex');
    const isJs = /\.m?js$/.test(bin);
    const args = ['mcp', 'add', name, '--url', url, ...(clientId ? ['--oauth-client-id', clientId] : []), ...(secret ? ['--oauth-client-secret', secret] : [])];
    return new Promise((resolve, reject) => {
      const p = spawn(isJs ? process.execPath : bin, isJs ? [bin, ...args] : args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
      let out = '', settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true; clearTimeout(t);
        try { p.kill(); } catch { /* gone */ }
        if (err) reject(err); else resolve();
      };
      const t = setTimeout(() => finish(/Added/i.test(out) ? undefined : new Error('codex mcp add가 응답하지 않습니다')), 30_000);
      const on = (d: Buffer) => { out += d; if (/Added .*MCP server/i.test(out)) finish(); };
      p.stdout.on('data', on); p.stderr.on('data', on);
      p.on('error', (e) => finish(e));
      p.on('exit', (code) => finish(code === 0 || /Added/i.test(out) ? undefined
        : new Error(out.split('\n').filter((l) => l.trim() && !/^WARNING:/.test(l)).slice(-3).join('\n') || 'codex mcp add 실패')));
    });
  }

  async logout(agent: AgentKind, name: string, claudeClear: (name: string) => Promise<void>) {
    if (agent === 'claude') await claudeClear(name);
    else {
      // without a system keyring (a headless server) codex keeps the tokens in a file but still tries the keyring first
      try { await this.cli('codex', ['mcp', 'logout', name]); }
      catch (e: any) {
        if (!/keyring/i.test(e?.message ?? '')) throw e;
        await this.cli('codex', ['mcp', 'logout', name, '-c', 'mcp_oauth_credentials_store=file']);
      }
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

// ---------- signing MCP servers in (OAuth) ----------

export interface ClaudeAuthHandle {
  url: string; needsUser: boolean; callbackPort?: number;
  submit: (callbackUrl: string) => Promise<void>;
  connected: () => Promise<boolean>;
  close: () => void;
}

interface Flow {
  pub: McpAuthFlow;
  submit: (url: string) => Promise<void>;
  stop: () => void;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** the one redirect_uri of an authorization URL, if it points back to this machine */
function redirectOf(authUrl: string): { uri: string; port: number } | undefined {
  try {
    const all = new URL(authUrl).searchParams.getAll('redirect_uri');
    if (all.length !== 1) return undefined;
    const r = new URL(all[0]);
    if (r.protocol !== 'http:' || !LOOPBACK.has(r.hostname)) return undefined;
    return { uri: all[0], port: Number(r.port || 80) };
  } catch { return undefined; }
}

/** a pasted address must be the CLI's own callback for this sign-in */
function checkPasted(pasted: string, redirectUri?: string): string {
  let u: URL;
  try { u = new URL(pasted.trim()); } catch { throw new Error('주소창의 전체 주소(http://localhost:…/callback?code=…)를 붙여 넣어 주세요'); }
  if (!u.searchParams.has('code') && !u.searchParams.has('error')) throw new Error('주소에 code가 없습니다. 로그인 후 넘어간 페이지의 주소 전체를 붙여 넣어 주세요');
  if (u.searchParams.get('error')) throw new Error(`서비스가 로그인을 거절했습니다: ${u.searchParams.get('error_description') || u.searchParams.get('error')}`);
  if (redirectUri) {
    const r = new URL(redirectUri);
    if (u.port !== r.port || u.pathname !== r.pathname) throw new Error('지금 진행 중인 로그인의 주소가 아닙니다. 마지막으로 연 로그인 페이지에서 받은 주소를 붙여 넣어 주세요');
  }
  return u.toString();
}

/**
 * The CLIs sign in with a browser and wait for it on a localhost port of this server. From the phone or the
 * Mac that page does not load, so the user pastes the address it ended on and it is handed to the CLI.
 * When the browser runs on this same machine the CLI gets the callback itself and the flow ends on its own.
 */
export class McpAuthManager {
  private flows = new Map<string, Flow>();

  constructor(
    private claudeStart: (name: string) => Promise<ClaudeAuthHandle>,
    private codexBin: () => string | null,
  ) {}

  get(id: string): McpAuthFlow | undefined { return this.flows.get(id)?.pub; }

  cancel(id: string) {
    const f = this.flows.get(id);
    if (!f) return;
    f.stop();
    this.flows.delete(id);
  }

  async start(agent: AgentKind, name: string): Promise<McpAuthFlow> {
    for (const [id, f] of this.flows) if (f.pub.agent === agent && f.pub.name === name) this.cancel(id);
    const flow = agent === 'claude' ? await this.startClaude(name) : await this.startCodex(name);
    this.flows.set(flow.pub.id, flow);
    // nobody finishes a sign-in after ten minutes; drop it then
    setTimeout(() => { if (this.flows.get(flow.pub.id) === flow) this.cancel(flow.pub.id); }, 10 * 60_000).unref();
    return flow.pub;
  }

  async callback(id: string, url: string): Promise<McpAuthFlow> {
    const f = this.flows.get(id);
    if (!f) throw new Error('로그인이 만료되었습니다. 다시 시작해 주세요');
    if (f.pub.done) return f.pub;
    const u = checkPasted(url, f.pub.redirectUri);
    try { await f.submit(u); } catch (e: any) {
      console.log(`[mcp] ${f.pub.agent} ${f.pub.name} sign-in failed: ${e?.message ?? e}`);
      throw e;
    }
    console.log(`[mcp] ${f.pub.agent} ${f.pub.name} signed in`);
    return f.pub;
  }

  private async startClaude(name: string): Promise<Flow> {
    const h = await this.claudeStart(name);
    const rd = redirectOf(h.url);
    const pub: McpAuthFlow = { id: randomUUID(), agent: 'claude', name, url: h.url, startedAt: Date.now(), redirectUri: rd?.uri, callbackPort: h.callbackPort ?? rd?.port };
    console.log(`[mcp] claude ${name}: sign-in started${pub.callbackPort ? ` (callback port ${pub.callbackPort})` : ''}`);
    let poll: NodeJS.Timeout | undefined;
    const end = (error?: string) => {
      if (pub.done || pub.error) return;
      if (error) pub.error = error; else pub.done = true;
      clearInterval(poll);
      setTimeout(h.close, 1000);
    };
    if (!h.needsUser) end();
    else {
      // signed in by a browser on this machine: the CLI reconnects the server by itself
      poll = setInterval(() => { h.connected().then((ok) => ok && end()).catch(() => { /* still waiting */ }); }, 3000);
    }
    return {
      pub,
      submit: async (url) => {
        try { await h.submit(url); end(); } catch (e: any) { throw new Error(e?.message ?? String(e)); }
      },
      stop: () => { clearInterval(poll); h.close(); },
    };
  }

  private startCodex(name: string): Promise<Flow> {
    const bin = this.codexBin();
    if (!bin) throw new Error('codex CLI가 없습니다');
    const isJs = /\.m?js$/.test(bin);
    const args = ['mcp', 'login', name, '--no-browser'];
    const proc: ChildProcessWithoutNullStreams = spawn(isJs ? process.execPath : bin, isJs ? [bin, ...args] : args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    const pub: McpAuthFlow = { id: randomUUID(), agent: 'codex', name, url: '', startedAt: Date.now() };
    let out = '';
    const tail = () => out.split('\n').map((l) => l.trim()).filter((l) => l && !/^WARNING:/.test(l) && !/^Callback URL/i.test(l)).slice(-3).join('\n');
    const exited = new Promise<number>((res) => proc.on('exit', (c) => res(c ?? 1)));
    exited.then((code) => {
      if (code === 0) pub.done = true;
      else if (!pub.done) pub.error = tail() || '로그인하지 못했습니다';
    });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { proc.kill(); reject(new Error(tail() || '로그인 주소를 받지 못했습니다')); }, 30_000);
      const on = (d: Buffer) => {
        out += d;
        const m = !pub.url && out.match(/https?:\/\/[^\s]+/);
        if (m) {
          pub.url = m[0];
          const rd = redirectOf(pub.url);
          pub.redirectUri = rd?.uri; pub.callbackPort = rd?.port;
          console.log(`[mcp] codex ${name}: sign-in started${pub.callbackPort ? ` (callback port ${pub.callbackPort})` : ''}`);
          clearTimeout(t);
          resolve({
            pub,
            submit: async (url) => {
              proc.stdin.write(url + '\n');
              const code = await Promise.race([exited, new Promise<number>((r) => setTimeout(() => r(-1), 60_000))]);
              if (code !== 0) throw new Error(code === -1 ? '인증을 마치지 못했습니다' : tail() || '인증하지 못했습니다');
            },
            stop: () => { try { proc.kill(); } catch { /* gone */ } },
          });
        }
      };
      proc.stdout.on('data', on); proc.stderr.on('data', on);
      proc.on('error', (e) => { clearTimeout(t); reject(e); });
      exited.then((code) => { if (!pub.url) { clearTimeout(t); reject(new Error(code === 0 ? '이 서버는 로그인이 필요 없습니다' : tail() || '로그인을 시작하지 못했습니다')); } });
    });
  }
}
