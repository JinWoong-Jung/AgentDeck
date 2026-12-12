import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { WebSocketServer, WebSocket } from 'ws';
import type { AgentKind, ClientMsg, CreateSessionReq, ServerMsg, SessionMeta } from '../../shared/types.js';
import { loadConfig } from './config.js';
import { RemoteAccess } from './remote.js';
import { Store } from './store.js';
import { SessionManager } from './sessions.js';
import { ClaudeDriver } from './adapters/claude.js';
import { CodexDriver } from './adapters/codex.js';
import { FakeDriver } from './adapters/fake.js';
import type { AgentDriver, Attachment } from './adapters/base.js';
import { Push } from './push.js';
import { expandPath, gitStatus, listDir, readText } from './fsapi.js';
import { Updater } from './updater.js';
import { setToolsDir } from './bins.js';
import { PrefsStore } from './prefs.js';
import { captureConsole, recentLog } from './logbuf.js';
import { usageReport } from './usagelog.js';
import { McpAuthManager, McpManager, ghStatus, getMemory, getPermissions, setMemory, setPermissions } from './agentconfig.js';
import { networkInterfaces } from 'node:os';

captureConsole();
const cfg = await loadConfig();
setToolsDir(cfg.dataDir);
const prefs = new PrefsStore(cfg.dataDir);
const store = new Store(cfg.dataDir);
const uploadsDir = join(cfg.dataDir, 'uploads');
mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });

const here = dirname(fileURLToPath(import.meta.url));
// dist/server/src -> project root; src -> project root
const root = [resolve(here, '../../../..'), resolve(here, '../..')].find((p) => existsSync(join(p, 'web'))) ?? process.cwd();
const webDist = join(root, 'web', 'dist');
const STARTED_AT = Date.now();
const VERSION: string = (() => { try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();

const claudeDriver = new ClaudeDriver(cfg.claudeBin);
const codexDriver = new CodexDriver(cfg.codexBin);
// prefer the CLIs installed on this machine when they are at least as new as the bundled ones
await Promise.all([claudeDriver.refresh(), codexDriver.refresh()]).catch((e) => console.error('[bins]', e?.message ?? e));
const realDrivers: Record<AgentKind, AgentDriver> = { claude: claudeDriver, codex: codexDriver };
const drivers: Record<AgentKind, AgentDriver> = process.env.AGENTDECK_FAKE_AGENTS === '1'
  ? { claude: new FakeDriver('claude', realDrivers.claude), codex: new FakeDriver('codex', realDrivers.codex) }
  : realDrivers;

// ---------------- websocket hub ----------------
interface Client { ws: WebSocket; subs: Set<string>; focus: string | null; visible: boolean }
const clients = new Set<Client>();

function send(c: Client, msg: ServerMsg) {
  if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
}

function broadcast(msg: ServerMsg, sessionId?: string) {
  for (const c of clients) {
    if (sessionId && !c.subs.has(sessionId)) continue;
    send(c, msg);
  }
}

const MIME_EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
function resolveUpload(id: string): Attachment | undefined {
  if (!/^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/.test(id)) return undefined;
  const p = join(uploadsDir, id);
  if (!existsSync(p)) return undefined;
  const mime = Object.entries(MIME_EXT).find(([, e]) => id.endsWith(e))?.[0] ?? 'image/png';
  return { path: p, mime };
}

const push = new Push(cfg);
push.isWatched = (sid) => [...clients].some((c) => c.visible && c.focus === sid);
push.allows = (kind) => prefs.allows(kind);
const sessions = new SessionManager(store, drivers, broadcast, push, resolveUpload);
const updater = new Updater(root, realDrivers, (k) => sessions.reloadAgent(k), () => restartSelf());
const remote = new RemoteAccess(cfg.port, root, (url) => { prefs.set({ publicUrl: url }); });
// a new login: running CLIs start again (after their turn) with it
claudeDriver.onAuthChange = () => sessions.reloadAgent('claude');
codexDriver.onAuthChange = () => sessions.reloadAgent('codex');
const mcp = new McpManager(cfg.dataDir, { claude: () => claudeDriver.cliPath(), codex: () => codexDriver.cliPath() },
  (k, v) => codexDriver.configWrite(k, v));
const mcpAuth = new McpAuthManager((name) => claudeDriver.mcpAuthStart(name), () => codexDriver.cliPath());

// ---------------- auth ----------------
const tokenHash = createHash('sha256').update(cfg.token).digest('hex');
const COOKIE = 'agentdeck';

function cookieOk(req: IncomingMessage): boolean {
  const raw = req.headers.cookie ?? '';
  const m = raw.split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!m) return false;
  const v = Buffer.from(m.slice(COOKIE.length + 1));
  const want = Buffer.from(tokenHash);
  return v.length === want.length && timingSafeEqual(v, want);
}

function tokenOk(t: unknown): boolean {
  if (typeof t !== 'string') return false;
  const a = Buffer.from(createHash('sha256').update(t).digest('hex'));
  return timingSafeEqual(a, Buffer.from(tokenHash));
}

function setCookie(req: IncomingMessage, res: ServerResponse) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${tokenHash}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 365}${secure}`);
}

// ---------------- http helpers ----------------
function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson<T = any>(req: IncomingMessage): Promise<T> {
  const b = await readBody(req);
  return b.length ? JSON.parse(b.toString('utf8')) : ({} as T);
}

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

function serveFile(res: ServerResponse, file: string, cache: string) {
  const type = STATIC_TYPES[extname(file)] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff' });
  createReadStream(file).pipe(res);
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
  if (!existsSync(webDist)) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('web/dist not found. Run `npm run build` first.');
    return;
  }
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join(webDist, rel);
  if (file.startsWith(webDist) && existsSync(file) && statSync(file).isFile()) {
    const immutable = rel.startsWith('/assets/');
    return serveFile(res, file, immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
  }
  serveFile(res, join(webDist, 'index.html'), 'no-cache');
}

// ---------------- routes ----------------
let failedLogins = 0;

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  const method = req.method ?? 'GET';

  // pairing link: /login?token=...  (used by the QR code / link printed at startup)
  if (p === '/login' && method === 'GET' && url.searchParams.get('token')) {
    if (tokenOk(url.searchParams.get('token'))) {
      setCookie(req, res);
      res.writeHead(302, { location: '/' });
      return res.end();
    }
    res.writeHead(302, { location: '/?login=failed' });
    return res.end();
  }

  if (p === '/api/login' && method === 'POST') {
    const body = await readJson(req);
    if (tokenOk(body.token)) { failedLogins = 0; setCookie(req, res); return json(res, 200, { ok: true }); }
    failedLogins++;
    await new Promise((r) => setTimeout(r, Math.min(5000, 300 * failedLogins)));
    return json(res, 401, { error: '토큰이 올바르지 않습니다' });
  }

  if (!p.startsWith('/api/')) return serveStatic(req, res, p);
  if (!cookieOk(req)) return json(res, 401, { error: 'unauthorized' });

  if (p === '/api/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/me') return json(res, 200, { ok: true, version: VERSION, defaultCwd: cfg.defaultCwd, home: homedir(), vapidKey: push.publicKey });

  if (p === '/api/agents') {
    const infos = await Promise.all(Object.values(drivers).map((d) => d.info()));
    return json(res, 200, infos);
  }

  if (p === '/api/sessions' && method === 'GET') return json(res, 200, sessions.list());
  if (p === '/api/sessions' && method === 'POST') {
    const body = await readJson<CreateSessionReq>(req);
    body.cwd = expandPath(body.cwd, cfg.defaultCwd);
    return json(res, 200, await sessions.create(body));
  }
  const sm = p.match(/^\/api\/sessions\/([\w-]+)$/);
  if (sm) {
    if (!sessions.get(sm[1])) return json(res, 404, { error: 'not found' });
    if (method === 'PATCH') {
      sessions.patch(sm[1], await readJson<any>(req));
      return json(res, 200, sessions.get(sm[1]));
    }
    if (method === 'DELETE') { sessions.remove(sm[1]); return json(res, 200, { ok: true }); }
  }

  const hm = p.match(/^\/api\/sessions\/([\w-]+)\/held\/([\w-]+)$/);
  if (hm && method === 'POST') {
    const b = await readJson<{ deliver: boolean }>(req);
    await sessions.releaseHeld(hm[1], hm[2], !!b.deliver);
    return json(res, 200, sessions.get(hm[1]));
  }

  const fm = p.match(/^\/api\/sessions\/([\w-]+)\/forward$/);
  if (fm && method === 'POST') {
    const b = await readJson<{ to: string }>(req);
    await sessions.forward(fm[1], b.to);
    return json(res, 200, { ok: true });
  }

  const cm = p.match(/^\/api\/sessions\/([\w-]+)\/commands$/);
  if (cm && method === 'GET') return json(res, 200, await sessions.commands(cm[1]));

  const rm = p.match(/^\/api\/sessions\/([\w-]+)\/reload$/);
  if (rm && method === 'POST') {
    await sessions.reloadHistory(rm[1]);
    return json(res, 200, { ok: true });
  }

  // ---- teams ----
  if (p === '/api/teams' && method === 'GET') return json(res, 200, sessions.teams());
  if (p === '/api/teams' && method === 'POST') return json(res, 200, sessions.createTeam(await readJson(req)));
  const tm = p.match(/^\/api\/teams\/([\w-]+)$/);
  if (tm) {
    if (method === 'PATCH') return json(res, 200, sessions.updateTeam(tm[1], await readJson(req)));
    if (method === 'DELETE') { sessions.removeTeam(tm[1]); return json(res, 200, { ok: true }); }
  }
  const tmm = p.match(/^\/api\/teams\/([\w-]+)\/members\/([\w-]+)$/);
  if (tmm) {
    if (method === 'PUT') return json(res, 200, sessions.setMember(tmm[1], tmm[2], await readJson(req)));
    if (method === 'DELETE') return json(res, 200, sessions.removeMember(tmm[1], tmm[2]));
  }

  // ---- plan usage ----
  if (p === '/api/usage') {
    const list = await Promise.all(Object.values(drivers).map((d) => d.usage?.().catch((e: any) => ({
      agent: d.kind, windows: [], error: String(e?.message ?? e), updatedAt: Date.now(),
    }))));
    return json(res, 200, list.filter(Boolean));
  }

  // ---- accounts ----
  if (p === '/api/accounts' && method === 'GET') {
    const list = await Promise.all(Object.values(drivers).map((d) => d.account?.().catch((e: any) => ({
      agent: d.kind, loggedIn: null, error: String(e?.message ?? e),
    }))));
    return json(res, 200, list.filter(Boolean));
  }
  const am = p.match(/^\/api\/accounts\/(claude|codex)\/(login|code|cancel|logout)$/);
  if (am && method === 'POST') {
    const d = drivers[am[1] as AgentKind];
    if (am[2] === 'login') { if (!d.login) return json(res, 400, { error: '지원하지 않습니다' }); return json(res, 200, await d.login()); }
    if (am[2] === 'code') { await d.loginCode?.((await readJson<{ code: string }>(req)).code ?? ''); return json(res, 200, await d.account!()); }
    if (am[2] === 'cancel') { d.cancelLogin?.(); return json(res, 200, { ok: true }); }
    await d.logout?.();
    return json(res, 200, { ok: true });
  }

  // ---- preferences shared by every device ----
  if (p === '/api/prefs' && method === 'GET') return json(res, 200, prefs.value);
  if (p === '/api/prefs' && method === 'PUT') return json(res, 200, prefs.set(await readJson(req)));

  // ---- the agents' own settings ----
  if (p === '/api/agent-config/permissions') {
    if (method === 'PUT') return json(res, 200, setPermissions(await readJson(req)));
    return json(res, 200, getPermissions());
  }
  if (p === '/api/agent-config/memory') {
    const agent = url.searchParams.get('agent') === 'codex' ? 'codex' : 'claude';
    const scope = url.searchParams.get('scope') === 'project' ? 'project' : 'global';
    const cwd = url.searchParams.get('cwd') ? expandPath(url.searchParams.get('cwd')!, cfg.defaultCwd) : undefined;
    if (method === 'PUT') return json(res, 200, setMemory(agent, scope, (await readJson<{ content: string }>(req)).content ?? '', cwd));
    return json(res, 200, getMemory(agent, scope, cwd));
  }
  // MCP: live state (Claude), signing in and out
  if (p === '/api/agent-config/mcp-status/claude') return json(res, 200, await claudeDriver.mcpStatus());
  if (p === '/api/agent-config/mcp-status/codex') return json(res, 200, await codexDriver.mcpStatus());
  if (p === '/api/agent-config/apps/codex') return json(res, 200, await codexDriver.apps(url.searchParams.has('refetch')));
  if (p === '/api/agent-config/gh') return json(res, 200, await ghStatus());
  if (p === '/api/usage-report' && method === 'GET') {
    const h = Math.min(Math.max(Number(url.searchParams.get('hours')) || 5, 0.25), 24 * 7);
    return json(res, 200, await usageReport(h, sessions.list()));
  }
  const ma = p.match(/^\/api\/agent-config\/mcp-auth\/(claude|codex)\/([\w.-]+)\/(login|logout)$/);
  if (ma && method === 'POST') {
    const agent = ma[1] as AgentKind;
    if (ma[3] === 'login') return json(res, 200, await mcpAuth.start(agent, ma[2]));
    await mcp.logout(agent, ma[2], (n) => claudeDriver.mcpClearAuth(n));
    return json(res, 200, { ok: true });
  }
  const mf = p.match(/^\/api\/agent-config\/mcp-auth\/([\w-]+)$/);
  if (mf) {
    if (method === 'DELETE') { mcpAuth.cancel(mf[1]); return json(res, 200, { ok: true }); }
    if (method === 'POST') return json(res, 200, await mcpAuth.callback(mf[1], (await readJson<{ url: string }>(req)).url ?? ''));
    const f = mcpAuth.get(mf[1]);
    return f ? json(res, 200, f) : json(res, 404, { error: '로그인이 만료되었습니다. 다시 시작해 주세요' });
  }
  const mm = p.match(/^\/api\/agent-config\/mcp\/(claude|codex)(?:\/([\w.-]+))?$/);
  if (mm) {
    const agent = mm[1] as AgentKind, name = mm[2];
    if (method === 'GET' && !name) return json(res, 200, await mcp.list(agent));
    if (method === 'POST' && !name) { await mcp.add(agent, await readJson(req)); return json(res, 200, await mcp.list(agent)); }
    if (method === 'DELETE' && name) { await mcp.remove(agent, name); return json(res, 200, await mcp.list(agent)); }
    if (method === 'PUT' && name) { await mcp.setEnabled(agent, name, !!(await readJson<{ enabled: boolean }>(req)).enabled); return json(res, 200, await mcp.list(agent)); }
  }

  // ---- server: log, restart, pairing another device ----
  if (p === '/api/server/log') return json(res, 200, { lines: recentLog(Number(url.searchParams.get('n')) || 300), pid: process.pid, startedAt: STARTED_AT, version: VERSION });
  if (p === '/api/server/restart' && method === 'POST') {
    json(res, 200, { ok: true });
    console.log('설정에서 서버를 다시 시작합니다');
    setTimeout(restartSelf, 300);
    return;
  }
  if (p === '/api/server/remote' && method === 'GET') return json(res, 200, await remote.status());
  if (p === '/api/server/tailscale-serve' && method === 'POST') {
    const b = await readJson<{ password?: string }>(req);
    return json(res, 200, await remote.serve(b.password || undefined));
  }
  if (p === '/api/server/autostart' && method === 'POST') {
    const b = await readJson<{ enable: boolean; password?: string }>(req);
    return json(res, 200, await remote.autostart(!!b.enable, b.password || undefined));
  }
  if (p === '/api/pair') {
    const urls: { url: string; label: string }[] = [];
    const add = (u: string, label: string) => { u = u.replace(/\/+$/, ''); if (u && !urls.some((x) => x.url === u)) urls.push({ url: u, label }); };
    if (prefs.value.publicUrl) add(prefs.value.publicUrl, '저장한 주소');
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
    const proto = String(req.headers['x-forwarded-proto'] ?? (host.endsWith('.ts.net') ? 'https' : 'http'));
    if (host && !/^(localhost|127\.|\[::1\])/.test(host)) add(`${proto}://${host}`, '지금 접속한 주소');
    // the server listens on 127.0.0.1 unless AGENTDECK_HOST says otherwise; then no LAN address reaches it
    const listensWide = !/^(127\.|localhost$|::1$)/.test(cfg.host);
    for (const list of listensWide ? Object.values(networkInterfaces()) : []) {
      for (const a of list ?? []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        add(`http://${a.address}:${cfg.port}`, a.address.startsWith('100.') ? 'Tailscale IP' : '같은 네트워크');
      }
    }
    return json(res, 200, { token: cfg.token, urls });
  }

  // ---- updates ----
  if (p === '/api/update' && method === 'GET') return json(res, 200, await updater.status(url.searchParams.get('refresh') === '1'));
  if (p === '/api/update' && method === 'POST') {
    const b = await readJson<{ target: 'agentdeck' | AgentKind }>(req);
    if (!['agentdeck', 'claude', 'codex'].includes(b.target)) return json(res, 400, { error: 'target?' });
    // runs in the background; the client polls GET /api/update for the log
    updater.update(b.target).catch(() => {});
    return json(res, 200, { ok: true });
  }

  // "/" commands before a session exists (the new-session composer)
  if (p === '/api/commands' && method === 'GET') {
    const agent = url.searchParams.get('agent') as AgentKind;
    const cwd = expandPath(url.searchParams.get('cwd') || cfg.defaultCwd, cfg.defaultCwd);
    if (!drivers[agent]) return json(res, 400, { error: 'agent?' });
    return json(res, 200, (await drivers[agent].commands?.({ agent, cwd } as SessionMeta)) ?? []);
  }

  if (p === '/api/existing') {
    const agent = url.searchParams.get('agent') as AgentKind;
    const cwd = url.searchParams.get('cwd') ? expandPath(url.searchParams.get('cwd')!, cfg.defaultCwd) : undefined;
    if (!drivers[agent]) return json(res, 400, { error: 'agent?' });
    return json(res, 200, await drivers[agent].listExisting(cwd));
  }

  if (p === '/api/fs/list') {
    const path = expandPath(url.searchParams.get('path') ?? undefined, cfg.defaultCwd);
    return json(res, 200, listDir(path, url.searchParams.get('files') === '1', url.searchParams.get('hidden') === '1'));
  }
  if (p === '/api/fs/read') {
    return json(res, 200, readText(expandPath(url.searchParams.get('path') ?? '', cfg.defaultCwd)));
  }
  if (p === '/api/git') {
    const sid = url.searchParams.get('session');
    const cwd = sid ? sessions.get(sid)?.cwd : expandPath(url.searchParams.get('cwd') ?? '', cfg.defaultCwd);
    if (!cwd) return json(res, 404, { error: 'no cwd' });
    return json(res, 200, await gitStatus(cwd));
  }

  if (p === '/api/upload' && method === 'POST') {
    const type = String(req.headers['content-type'] ?? '').split(';')[0];
    const ext = MIME_EXT[type];
    if (!ext) return json(res, 415, { error: '이미지(png/jpg/gif/webp)만 올릴 수 있습니다' });
    const buf = await readBody(req, 15 * 1024 * 1024);
    const id = randomUUID() + ext;
    writeFileSync(join(uploadsDir, id), buf, { mode: 0o600 });
    return json(res, 200, { id });
  }
  const um = p.match(/^\/api\/uploads\/([\w.-]+)$/);
  if (um) {
    const a = resolveUpload(um[1]);
    if (!a) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': a.mime, 'cache-control': 'private, max-age=31536000, immutable' });
    return createReadStream(a.path).pipe(res);
  }

  if (p === '/api/push/subscribe' && method === 'POST') { push.subscribe(await readJson(req)); return json(res, 200, { ok: true }); }
  if (p === '/api/push/unsubscribe' && method === 'POST') { push.unsubscribe((await readJson(req)).endpoint); return json(res, 200, { ok: true }); }
  if (p === '/api/push/test' && method === 'POST') {
    const s = sessions.list()[0];
    push.notify(s ?? ({ id: 'test' } as any), 'AgentDeck', '알림이 정상적으로 동작합니다 ✓');
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'not found' });
}

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[http]', req.method, req.url, e?.message ?? e);
    if (!res.headersSent) json(res, e?.status ?? 500, { error: String(e?.message ?? e) });
    else res.end();
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname !== '/ws' || !cookieOk(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  const c: Client = { ws, subs: new Set(), focus: null, visible: true };
  clients.add(c);
  send(c, { t: 'hello', sessions: sessions.list(), teams: sessions.teams(), version: VERSION });
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const ping = setInterval(() => {
    if (!alive) { ws.terminate(); return; }
    alive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }, 30000);
  ws.on('close', () => { clients.delete(c); clearInterval(ping); });
  ws.on('message', async (data) => {
    let msg: ClientMsg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    try {
      switch (msg.t) {
        case 'ping': send(c, { t: 'pong' }); break;
        case 'subscribe': {
          c.subs.add(msg.sessionId);
          const h = sessions.history(msg.sessionId);
          const after = msg.afterSeq ?? 0;
          send(c, { t: 'history', sessionId: msg.sessionId, events: h.events.filter((e) => e.seq > after), live: h.live });
          break;
        }
        case 'unsubscribe': c.subs.delete(msg.sessionId); break;
        case 'focus': c.focus = msg.sessionId; c.visible = msg.visible; break;
        case 'send': await sessions.send(msg.sessionId, msg.text ?? '', msg.images ?? []); break;
        case 'interrupt': await sessions.interrupt(msg.sessionId); break;
        case 'permission':
          sessions.answer(msg.sessionId, msg.reqId, { choice: msg.choice, message: msg.message, answers: msg.answers, nextMode: msg.nextMode });
          break;
        case 'set_mode': await sessions.setMode(msg.sessionId, msg.mode); break;
        case 'set_model': await sessions.setModel(msg.sessionId, msg.model); break;
        case 'set_effort': await sessions.setEffort(msg.sessionId, String(msg.effort ?? '')); break;
        case 'mark_read': sessions.markRead(msg.sessionId); break;
      }
    } catch (e: any) {
      send(c, { t: 'error', message: String(e?.message ?? e) });
    }
  });
});

let listenTries = 0;
server.on('error', (e: NodeJS.ErrnoException) => {
  // right after a self-restart the old process may still hold the port for a moment
  if (e.code === 'EADDRINUSE' && process.env.AGENTDECK_RESTARTED && listenTries++ < 40) {
    setTimeout(() => server.listen(cfg.port, cfg.host), 500);
    return;
  }
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  ${cfg.host}:${cfg.port} 포트를 이미 다른 프로그램이 쓰고 있습니다.`);
    console.error(`  - AgentDeck이 이미 켜져 있다면 그대로 쓰면 됩니다. 확인: ss -ltnp | grep ${cfg.port}`);
    console.error(`  - 기존 AgentDeck을 끄려면: pkill -f server/dist/server/src/index.js`);
    console.error(`  - 다른 포트를 쓰려면 ${cfg.dataDir}/config.json 의 "port" 값을 바꾸세요.\n`);
    process.exit(1);
  }
  throw e;
});

server.listen(cfg.port, cfg.host, () => {
  const base = `http://${cfg.host === '0.0.0.0' ? 'localhost' : cfg.host}:${cfg.port}`;
  console.log(`\n  AgentDeck ${VERSION} listening on ${base}`);
  console.log(`  data dir : ${cfg.dataDir}`);
  console.log(`  login    : ${base}/login?token=${cfg.token}`);
  console.log(`  (behind tailscale serve, open https://<machine>.<tailnet>.ts.net/login?token=… once on each device)\n`);
});

/** after an update: start the new build and let this process go */
function restartSelf() {
  console.log('restarting for the update…');
  sessions.shutdown();
  for (const d of Object.values(drivers)) d.shutdown();
  for (const c of clients) { try { c.ws.close(1012, 'restart'); } catch { /* ignore */ } }
  server.close();
  // systemd (Restart=on-failure) starts us again when we exit with an error code
  if (process.env.INVOCATION_ID) { setTimeout(() => process.exit(75), 300); return; }
  const log = openSync(join(cfg.dataDir, 'server.log'), 'a');
  const child = spawn(process.execPath, process.argv.slice(1), {
    cwd: process.cwd(), detached: true, stdio: ['ignore', log, log], env: { ...process.env, AGENTDECK_RESTARTED: '1' },
  });
  child.unref();
  console.log(`새 서버 프로세스(pid ${child.pid})로 넘깁니다. 로그: ${join(cfg.dataDir, 'server.log')}`);
  setTimeout(() => process.exit(0), 300);
}

function shutdown() {
  console.log('shutting down…');
  sessions.shutdown();
  for (const d of Object.values(drivers)) d.shutdown();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// keep the server up if an agent library throws asynchronously
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
