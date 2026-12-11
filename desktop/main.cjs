// AgentDeck desktop (macOS): a launcher for AgentDeck servers.
//  - "This Mac": runs the bundled AgentDeck server locally with the Mac's own claude / codex.
//  - SSH servers: opens an SSH tunnel (using ~/.ssh/config) and signs in with the server's token.
//  - URL servers: opens a URL such as https://lab.tailnet.ts.net.
// Every server gets its own window and cookie partition.
const { app, BrowserWindow, ipcMain, Menu, shell, nativeTheme } = require('electron');
const { spawn, execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');

app.setName('AgentDeck');

// ---------- PATH: apps started from Finder get a bare PATH; use the login shell's ----------
function loadShellPath() {
  if (process.platform === 'win32') return;
  const shellBin = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  try {
    const out = execFileSync(shellBin, ['-ilc', 'printf "__AD__%s__AD__" "$PATH"'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/__AD__(.*)__AD__/);
    if (m && m[1]) process.env.PATH = m[1];
  } catch { /* keep default */ }
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.npm-global/bin')];
  const parts = (process.env.PATH || '').split(':');
  for (const e of extra) if (!parts.includes(e)) parts.push(e);
  process.env.PATH = parts.filter(Boolean).join(':');
}
loadShellPath();

function which(cmd) {
  for (const dir of (process.env.PATH || '').split(':')) {
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

// ---------- persistence ----------
const serversFile = () => path.join(app.getPath('userData'), 'servers.json');
function loadServers() {
  try { return JSON.parse(fs.readFileSync(serversFile(), 'utf8')); } catch { return []; }
}
function saveServers(list) {
  fs.mkdirSync(path.dirname(serversFile()), { recursive: true });
  fs.writeFileSync(serversFile(), JSON.stringify(list, null, 2));
}

function sshHosts() {
  try {
    const txt = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
    const hosts = [];
    for (const line of txt.split('\n')) {
      const m = line.match(/^\s*Host\s+(.+)$/i);
      if (m) for (const h of m[1].split(/\s+/)) if (h && !/[*?!]/.test(h)) hosts.push(h);
    }
    return [...new Set(hosts)];
  } catch { return []; }
}

// ---------- helpers ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** resolves with the HTTP status of /api/me, or 0 when nothing answers */
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/me', timeout: 2500 }, (res) => { res.resume(); resolve(res.statusCode || 0); });
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
  });
}

async function waitFor(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const st = await probe(port);
    if (st === 200 || st === 401) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function sshExec(host, command, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, command], { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// ~ must stay unquoted so the remote shell expands it
const remotePath = (p) => (p.startsWith('~/') ? `~/${shq(p.slice(2))}` : p === '~' ? '~' : shq(p));

// ---------- connections ----------
/** id -> { port, proc?, window } */
const conns = new Map();
let launcher = null;
let localServer = null; // { proc, port }

function sendStatus(id, text) {
  if (launcher && !launcher.isDestroyed()) launcher.webContents.send('servers:status', { id, text });
}

const bundleDir = path.join(__dirname, 'bundle');

async function startLocal() {
  if (localServer && (await probe(localServer.port))) return localServer.port;
  const entry = path.join(bundleDir, 'server', 'dist', 'server', 'src', 'index.js');
  if (!fs.existsSync(entry)) throw new Error('앱에 서버가 포함되어 있지 않습니다 (bundle 누락)');
  const port = await freePort();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    AGENTDECK_PORT: String(port),
    AGENTDECK_HOST: '127.0.0.1',
    // use the Mac's own CLIs: the app does not ship the large per-platform binaries
    CLAUDE_BIN: which('claude') || '/nonexistent/claude',
    CODEX_BIN: which('codex') || '/nonexistent/codex',
  };
  const proc = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logFile = path.join(app.getPath('userData'), 'local-server.log');
  const log = fs.createWriteStream(logFile, { flags: 'a' });
  proc.stdout.pipe(log); proc.stderr.pipe(log);
  proc.on('exit', () => { if (localServer?.proc === proc) localServer = null; });
  localServer = { proc, port };
  if (!(await waitFor(port, 20000))) throw new Error(`로컬 서버가 시작되지 않았습니다. 로그: ${logFile}`);
  return port;
}

function localToken() {
  const home = process.env.AGENTDECK_HOME || path.join(os.homedir(), '.agentdeck');
  return JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).token;
}

async function openTunnel(server, remotePort) {
  const port = await freePort();
  const proc = spawn('ssh', [
    '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-L', `${port}:127.0.0.1:${remotePort}`, server.host,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => proc.on('exit', r));
  // wait until the forward is listening (or ssh gave up)
  const ok = await Promise.race([
    (async () => {
      for (let i = 0; i < 40; i++) {
        const listening = await new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => { s.end(); r(true); }); s.on('error', () => r(false)); });
        if (listening) return true;
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    })(),
    exited.then(() => false),
  ]);
  if (!ok) { proc.kill(); throw new Error(`SSH 터널을 열지 못했습니다. ${stderr.trim()}`); }
  return { port, proc };
}

async function connect(id, opts = {}) {
  // an open window is reused, but always signed in again: the token on the server may have changed

  if (id === 'local') {
    sendStatus(id, '로컬 서버 시작 중…');
    const port = await startLocal();
    const url = `http://127.0.0.1:${port}/login?token=${encodeURIComponent(localToken())}`;
    openServerWindow(id, '이 Mac', url, 'persist:local');
    conns.set(id, { ...conns.get(id), port });
    return { ok: true };
  }

  const server = loadServers().find((s) => s.id === id);
  if (!server) throw new Error('서버를 찾을 수 없습니다');

  if (server.type === 'url') {
    openServerWindow(id, server.name, server.url, `persist:srv-${id}`);
    return { ok: true };
  }

  // SSH: read the remote token/port, then tunnel
  sendStatus(id, `${server.host}에 SSH 연결 중…`);
  const home = (server.dataDir || '~/.agentdeck').replace(/\/+$/, '');
  const r = await sshExec(server.host, `cat ${remotePath(home)}/config.json`);
  if (r.code === 255) {
    throw new Error(`SSH 접속 실패: ${r.stderr.trim() || 'unknown'}\n비밀번호 입력 없이 접속되도록 SSH 키(ssh-agent)를 설정해 주세요.`);
  }
  if (r.code !== 0) {
    return { ok: false, canStart: true, error: '원격 서버에서 AgentDeck 설정을 찾지 못했습니다. 설치 후 한 번 실행했는지 확인해 주세요.' };
  }
  let cfg;
  try { cfg = JSON.parse(r.stdout); } catch { throw new Error('원격 config.json을 읽을 수 없습니다'); }
  const remotePort = Number(cfg.port || 8787);

  let conn = conns.get(id);
  if (!conn?.proc || conn.proc.exitCode !== null) {
    sendStatus(id, 'SSH 터널 여는 중…');
    const t = await openTunnel(server, remotePort);
    conn = { ...t };
    conns.set(id, conn);
    t.proc.on('exit', () => { const c = conns.get(id); if (c?.proc === t.proc) c.proc = null; });
  }
  sendStatus(id, '원격 AgentDeck 확인 중…');
  if (!(await waitFor(conn.port, opts.afterStart ? 15000 : 4000))) {
    return { ok: false, canStart: true, error: `원격 AgentDeck 서버(포트 ${remotePort})가 응답하지 않습니다. 꺼져 있는 것 같습니다.` };
  }
  openServerWindow(id, server.name, `http://127.0.0.1:${conn.port}/login?token=${encodeURIComponent(cfg.token)}`, `persist:srv-${id}`);
  return { ok: true };
}

async function startRemote(id) {
  const server = loadServers().find((s) => s.id === id);
  if (!server || server.type !== 'ssh') throw new Error('SSH 서버만 원격으로 시작할 수 있습니다');
  sendStatus(id, '원격에서 AgentDeck 시작 중…');
  const dir = server.remoteDir || '~/AgentDeck';
  // prefer the systemd user unit when it is installed; otherwise start in the background
  const cmd = `if systemctl --user cat agentdeck >/dev/null 2>&1; then systemctl --user start agentdeck; else cd ${remotePath(dir)} && mkdir -p ~/.agentdeck && (nohup node server/dist/server/src/index.js >> ~/.agentdeck/server.log 2>&1 &) ; fi`;
  const r = await sshExec(server.host, `bash -lc ${shq(cmd)}`);
  if (r.code !== 0) throw new Error(`원격 시작 실패: ${(r.stderr || r.stdout).trim()}`);
  await new Promise((res) => setTimeout(res, 1500));
  return connect(id, { afterStart: true });
}

function openServerWindow(id, title, url, partition) {
  const open = conns.get(id)?.window;
  if (open && !open.isDestroyed()) {
    open.loadURL(url);
    open.show(); open.focus();
    if (launcher && !launcher.isDestroyed()) launcher.webContents.send('servers:status', { id, text: '' });
    return;
  }
  const win = new BrowserWindow({
    width: 1360, height: 880, minWidth: 420, minHeight: 500, title: `AgentDeck — ${title}`,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101216' : '#f9f8f5',
    webPreferences: { partition, preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  win.on('page-title-updated', (e) => { e.preventDefault(); });
  wireLinks(win, url);
  win.loadURL(url);
  const c = conns.get(id) || {};
  conns.set(id, { ...c, window: win });
  win.on('closed', () => { const cur = conns.get(id); if (cur) cur.window = null; });
  if (launcher && !launcher.isDestroyed()) launcher.webContents.send('servers:status', { id, text: '' });
}

function wireLinks(win, baseUrl) {
  const origin = (() => { try { return new URL(baseUrl).origin; } catch { return ''; } })();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) {
      try { if (new URL(url).origin === origin) return { action: 'allow' }; } catch { /* ignore */ }
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
}

function showLauncher() {
  if (launcher && !launcher.isDestroyed()) { launcher.show(); launcher.focus(); return; }
  launcher = new BrowserWindow({
    width: 760, height: 740, minWidth: 420, minHeight: 480, title: 'AgentDeck',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101216' : '#f9f8f5',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  launcher.loadFile(path.join(__dirname, 'launcher.html'));
  launcher.on('closed', () => { launcher = null; });
}

// ---------- IPC (only the local launcher page may call these) ----------
function fromLauncher(e) {
  return launcher && !launcher.isDestroyed() && e.sender === launcher.webContents;
}
function guard(fn) {
  return async (e, ...args) => {
    if (!fromLauncher(e)) throw new Error('forbidden');
    return fn(...args);
  };
}

ipcMain.handle('server:reconnect', async (e) => {
  for (const [id, c] of conns) {
    if (c.window && !c.window.isDestroyed() && c.window.webContents === e.sender) {
      try { const r = await connect(id); return r?.ok ? { ok: true } : { ok: false, error: r?.error }; }
      catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
    }
  }
  return { ok: false, error: 'unknown window' };
});

ipcMain.handle('servers:list', guard(async () => ({
  servers: loadServers(), sshHosts: sshHosts(),
  local: { claude: which('claude'), codex: which('codex') },
  version: app.getVersion(),
})));
ipcMain.handle('servers:save', guard(async (s) => {
  const list = loadServers();
  const clean = {
    id: s.id || crypto.randomUUID(), name: String(s.name || s.host || s.url || '서버').slice(0, 80), type: s.type === 'url' ? 'url' : 'ssh',
    host: s.type === 'ssh' ? String(s.host || '').trim() : undefined,
    remoteDir: s.type === 'ssh' ? String(s.remoteDir || '~/AgentDeck').trim() : undefined,
    url: s.type === 'url' ? String(s.url || '').trim().replace(/\/+$/, '') : undefined,
  };
  if (clean.type === 'ssh' && !/^[\w.@:-]+$/.test(clean.host)) throw new Error('SSH 호스트 형식이 올바르지 않습니다');
  if (clean.type === 'url' && !/^https?:\/\//.test(clean.url)) throw new Error('URL은 http(s)://로 시작해야 합니다');
  const i = list.findIndex((x) => x.id === clean.id);
  if (i >= 0) list[i] = clean; else list.push(clean);
  saveServers(list);
  return clean;
}));
ipcMain.handle('servers:remove', guard(async (id) => {
  saveServers(loadServers().filter((s) => s.id !== id));
  const c = conns.get(id);
  c?.proc?.kill(); c?.window?.close();
  conns.delete(id);
}));
const safe = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { return { ok: false, error: String(e?.message ?? e) }; } };
ipcMain.handle('servers:connect', guard(safe((id) => connect(id))));
ipcMain.handle('servers:startRemote', guard(safe((id) => startRemote(id))));

// ---------- menu ----------
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: '파일', submenu: [
      { label: '서버 목록', accelerator: 'CmdOrCtrl+Shift+L', click: showLauncher },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'GitHub', click: () => shell.openExternal('https://github.com/JinWoong-Jung/AgentDeck') }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  buildMenu();
  showLauncher();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) showLauncher(); });
});

// keep running in the dock on macOS like other Mac apps; agents keep working
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  for (const c of conns.values()) { try { c.proc?.kill(); } catch { /* ignore */ } }
  try { localServer?.proc.kill('SIGTERM'); } catch { /* ignore */ }
});
