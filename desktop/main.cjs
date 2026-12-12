// AgentDeck desktop (macOS): a launcher for AgentDeck servers.
//  - "This Mac": runs the bundled AgentDeck server locally with the Mac's own claude / codex.
//  - SSH servers: connects with the system ssh (~/.ssh/config; a password or code is asked in the app),
//    starts AgentDeck there when it is not running, tunnels to it and signs in with the server's token.
//  - URL servers: opens a URL such as https://lab.tailnet.ts.net.
// Every server gets its own window and cookie partition.
const { app, BrowserWindow, ipcMain, Menu, shell, nativeTheme, dialog, safeStorage } = require('electron');
const { spawn, execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { SshHub } = require('./ssh.cjs');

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
    AGENTDECK_DESKTOP: '1',
    // the app does not ship the large per-platform binaries: the server uses the Mac's own CLIs,
    // or copies it installs into ~/.agentdeck/tools (Settings → 업데이트)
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

// ---------- SSH: one connection per server, questions asked in the launcher ----------
let hub = null;
const secretsFile = () => path.join(app.getPath('userData'), 'ssh-secrets.json');
function loadSecrets() { try { return JSON.parse(fs.readFileSync(secretsFile(), 'utf8')); } catch { return {}; } }
function saveSecrets(x) { fs.writeFileSync(secretsFile(), JSON.stringify(x, null, 2), { mode: 0o600 }); }
// whether passwords can go to the keychain; known once the app is ready
let keychain = false;
async function checkKeychain() {
  try { keychain = !!(await safeStorage.isAsyncEncryptionAvailable()); } catch { keychain = false; }
  // Linux without a keyring would only obfuscate: do not offer to store there
  if (keychain && process.platform === 'linux') { try { keychain = safeStorage.getSelectedStorageBackend() !== 'basic_text'; } catch { keychain = false; } }
}
const canSave = () => keychain;

/** questions waiting for the user: reqId -> resolve */
const asks = new Map();
function launcherReady() {
  showLauncher();
  const wc = launcher.webContents;
  return wc.isLoading() ? new Promise((r) => wc.once('did-finish-load', r)) : Promise.resolve();
}

async function askUser(q) {
  const server = loadServers().find((s) => s.id === q.id);
  const name = server?.name || q.host;
  if (q.kind === 'hostkey') {
    const opts = {
      type: 'question', message: `${name}에 처음 접속합니다`,
      detail: `${q.prompt}\n\n이 서버가 맞다면 접속을 누르세요. 다음부터는 묻지 않습니다.`,
      buttons: ['접속', '취소'], defaultId: 0, cancelId: 1,
    };
    const { response } = launcher && !launcher.isDestroyed() ? await dialog.showMessageBox(launcher, opts) : await dialog.showMessageBox(opts);
    return response === 0 ? 'yes' : null;
  }
  await launcherReady();
  const reqId = crypto.randomUUID();
  return new Promise((resolve) => {
    asks.set(reqId, resolve);
    launcher.webContents.send('servers:ask', {
      reqId, id: q.id, name, prompt: q.prompt, kind: q.kind,
      canSave: canSave() && (q.kind === 'password' || q.kind === 'passphrase'),
    });
    launcher.show(); launcher.focus();
  });
}

function sshHub() {
  if (hub) return hub;
  hub = new SshHub({
    helperDir: path.join(app.getPath('userData'), 'ssh'),
    nodeBin: process.execPath,
    ask: askUser,
    saved: async (id, prompt) => {
      const enc = loadSecrets()[id]?.[prompt];
      if (!enc || !canSave()) return null;
      try { return (await safeStorage.decryptStringAsync(Buffer.from(enc, 'base64'))).result; } catch { return null; }
    },
    store: async (id, prompt, answer) => {
      if (!canSave()) return;
      const enc = (await safeStorage.encryptStringAsync(answer)).toString('base64');
      const all = loadSecrets();
      all[id] = { ...(all[id] || {}), [prompt]: enc };
      saveSecrets(all);
    },
  });
  return hub;
}

const START_FAIL = {
  3: (dir) => `원격에 ${dir} 폴더가 없습니다. 서버 설정의 설치 경로를 확인해 주세요.`,
  4: (dir) => `원격 ${dir}에 빌드된 AgentDeck이 없습니다. README대로 설치하고 npm run build 했는지 확인해 주세요.`,
  5: () => '원격에서 node를 찾지 못했습니다. node 22 이상을 설치해 주세요.',
};

/** start AgentDeck on the server in the background; it keeps running after SSH disconnects */
async function remoteStart(id, server) {
  const dir = server.remoteDir || '~/AgentDeck';
  const script = [
    `cd ${remotePath(dir)} 2>/dev/null || exit 3`,
    'test -f server/dist/server/src/index.js || exit 4',
    'if systemctl --user cat agentdeck >/dev/null 2>&1; then systemctl --user start agentdeck; exit $?; fi',
    'NODE=$(command -v node || ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)',
    '[ -n "$NODE" ] || exit 5',
    'mkdir -p "$HOME/.agentdeck"',
    'if command -v setsid >/dev/null 2>&1; then D=setsid; else D=; fi',
    '$D nohup "$NODE" server/dist/server/src/index.js >> "$HOME/.agentdeck/server.log" 2>&1 < /dev/null &',
    'echo started',
  ].join('\n');
  // an interactive login shell, so agents get the same PATH (conda, nvm, ...) as in a terminal;
  // plain sh when the user's shell setup does not cope with running without a terminal
  let r = await sshHub().exec(id, `\${SHELL:-/bin/bash} -lic ${shq(script)} < /dev/null`, 40000);
  if (r.code !== 0 && !START_FAIL[r.code]) r = await sshHub().exec(id, `/bin/sh -c ${shq(script)}`, 40000);
  if (START_FAIL[r.code]) throw new Error(START_FAIL[r.code](dir));
  if (r.code !== 0) throw new Error(`원격에서 AgentDeck을 켜지 못했습니다: ${(r.stderr || r.stdout).trim().split('\n').slice(-6).join('\n')}`);
}

async function remoteConfig(id) {
  const r = await sshHub().exec(id, 'cat ~/.agentdeck/config.json');
  if (r.code !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { throw new Error('원격 ~/.agentdeck/config.json을 읽을 수 없습니다'); }
}

async function remoteLogTail(id) {
  const r = await sshHub().exec(id, 'tail -n 8 ~/.agentdeck/server.log 2>/dev/null');
  return r.stdout.trim();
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

  // SSH: connect, start AgentDeck there if needed, then tunnel to it
  sendStatus(id, `${server.host}에 SSH 연결 중…`);
  await sshHub().ensure(id, server.host);
  let cfg = await remoteConfig(id);
  let started = false;
  if (!cfg) {
    // AgentDeck never ran there: its first start writes the config
    sendStatus(id, '원격에서 AgentDeck 켜는 중…');
    await remoteStart(id, server);
    started = true;
    for (let i = 0; i < 30 && !cfg; i++) { await new Promise((r) => setTimeout(r, 500)); cfg = await remoteConfig(id); }
    if (!cfg) return { ok: false, canStart: true, error: `원격 AgentDeck이 켜지지 않았습니다.\n${await remoteLogTail(id)}`.trim() };
  }
  const remotePort = Number(cfg.port || 8787);
  sendStatus(id, 'SSH 터널 여는 중…');
  const port = await sshHub().forward(id, remotePort);
  conns.set(id, { ...conns.get(id), port });
  sendStatus(id, '원격 AgentDeck 확인 중…');
  if (!(await waitFor(port, started || opts.afterStart ? 20000 : 3000))) {
    if (started || opts.afterStart) {
      return { ok: false, canStart: true, error: `원격 AgentDeck(포트 ${remotePort})이 응답하지 않습니다.\n${await remoteLogTail(id)}`.trim() };
    }
    // not running: start it and wait
    sendStatus(id, '원격에서 AgentDeck 켜는 중…');
    await remoteStart(id, server);
    return connect(id, { afterStart: true });
  }
  openServerWindow(id, server.name, `http://127.0.0.1:${port}/login?token=${encodeURIComponent(cfg.token)}`, `persist:srv-${id}`);
  return { ok: true };
}

async function startRemote(id) {
  const server = loadServers().find((s) => s.id === id);
  if (!server || server.type !== 'ssh') throw new Error('SSH 서버만 원격으로 시작할 수 있습니다');
  sendStatus(id, `${server.host}에 SSH 연결 중…`);
  await sshHub().ensure(id, server.host);
  sendStatus(id, '원격에서 AgentDeck 켜는 중…');
  await remoteStart(id, server);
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
  win.on('closed', () => {
    const cur = conns.get(id); if (cur) cur.window = null;
    if (launcher && !launcher.isDestroyed()) launcher.webContents.send('servers:status', { id, text: '' });
  });
  if (launcher && !launcher.isDestroyed()) launcher.webContents.send('servers:status', { id, text: '' });
}

function hasCli(kind) {
  const tools = path.join(process.env.AGENTDECK_HOME || path.join(os.homedir(), '.agentdeck'), 'tools', 'node_modules');
  return !!which(kind) || fs.existsSync(kind === 'claude'
    ? path.join(tools, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
    : path.join(tools, '@openai', 'codex', 'bin', 'codex.js'));
}

function isOpen(id) {
  const w = conns.get(id)?.window;
  return !!w && !w.isDestroyed();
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
  launcher.on('closed', () => {
    launcher = null;
    // nobody left to answer: cancel what was being asked
    for (const r of asks.values()) r(null);
    asks.clear();
  });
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

// ---------- app updates from GitHub releases ----------
// The windows show web pages served by AgentDeck servers, so most changes arrive by updating the server.
// The app itself (launcher, SSH tunnels, bundled local server) updates here: download the release zip,
// swap the .app bundle after quitting, and start again.
const REPO = 'JinWoong-Jung/AgentDeck';
let releaseCache = null;

function newerThan(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

async function latestRelease() {
  if (releaseCache && Date.now() - releaseCache.at < 10 * 60_000) return releaseCache.value;
  const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'AgentDeck-desktop' }, signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`GitHub 응답 ${r.status}`);
  const j = await r.json();
  const zip = (j.assets || []).find((a) => /mac-arm64\.zip$/.test(a.name));
  const value = { version: String(j.tag_name || '').replace(/^v/, ''), zip: zip && zip.browser_download_url, page: j.html_url };
  releaseCache = { at: Date.now(), value };
  return value;
}

/** the .app bundle this process runs from, or null in development */
function appBundle() {
  const b = path.resolve(process.execPath, '..', '..', '..');
  return app.isPackaged && b.endsWith('.app') ? b : null;
}

async function appVersion() {
  const current = app.getVersion();
  try {
    const l = await latestRelease();
    const bundle = appBundle();
    let note;
    if (!bundle) note = '개발 모드에서는 업데이트하지 않습니다';
    else { try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); } catch { note = `${path.dirname(bundle)}에 쓸 권한이 없어 직접 내려받아야 합니다`; } }
    return { current, latest: l.version, canUpdate: !!bundle && !note && !!l.zip && newerThan(l.version, current), note };
  } catch (e) {
    return { current, canUpdate: false, note: `최신 버전을 확인하지 못했습니다 (${e.message})` };
  }
}

let updating = false;
const updateFailedFlag = () => path.join(app.getPath('userData'), 'update-failed');

// macOS blocks replacing an app in /Applications unless the user allows it under App Management
function reportFailedUpdate() {
  const flag = updateFailedFlag();
  if (!fs.existsSync(flag)) return;
  try { fs.rmSync(flag); } catch { /* ignore */ }
  dialog.showMessageBox({
    type: 'warning',
    message: '앱을 업데이트하지 못했습니다',
    detail: 'macOS가 응용 프로그램 폴더의 앱을 바꾸지 못하게 막았습니다. 시스템 설정 → 개인정보 보호 및 보안 → 앱 관리에서 AgentDeck을 켠 뒤 다시 업데이트하세요.',
    buttons: ['설정 열기', '닫기'],
    defaultId: 0,
  }).then(({ response }) => {
    if (response === 0) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles');
  });
}
async function appUpdate() {
  if (updating) return { ok: false, error: '이미 업데이트 중입니다' };
  const bundle = appBundle();
  if (!bundle) return { ok: false, error: '개발 모드에서는 업데이트하지 않습니다' };
  updating = true;
  try {
    const l = await latestRelease();
    if (!l.zip) throw new Error('릴리스에 Mac 앱 zip이 없습니다');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-update-'));
    const zipFile = path.join(tmp, 'app.zip');
    const r = await fetch(l.zip, { headers: { 'user-agent': 'AgentDeck-desktop' } });
    if (!r.ok || !r.body) throw new Error(`내려받기 실패 (${r.status})`);
    const { Readable } = require('node:stream');
    const { pipeline } = require('node:stream/promises');
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(zipFile));
    const outDir = path.join(tmp, 'x');
    await new Promise((res, rej) => execFile('ditto', ['-x', '-k', zipFile, outDir], (err) => (err ? rej(err) : res())));
    const name = fs.readdirSync(outDir).find((n) => n.endsWith('.app'));
    if (!name) throw new Error('zip 안에 앱이 없습니다');
    const fresh = path.join(outDir, name);
    try { execFileSync('xattr', ['-dr', 'com.apple.quarantine', fresh]); } catch { /* not set */ }
    // swap the bundle once this process has exited, then start the new app
    const script = path.join(tmp, 'swap.sh');
    fs.writeFileSync(script, [
      '#!/bin/bash',
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done`,
      `rm -rf ${shq(bundle + '.old')}`,
      `if mv ${shq(bundle)} ${shq(bundle + '.old')} && mv ${shq(fresh)} ${shq(bundle)}; then rm -rf ${shq(bundle + '.old')}; else`,
      `  [ -e ${shq(bundle)} ] || mv ${shq(bundle + '.old')} ${shq(bundle)}; touch ${shq(updateFailedFlag())}; fi`,
      `open ${shq(bundle)}`,
      `rm -rf ${shq(tmp)}`,
    ].join('\n'), { mode: 0o755 });
    spawn('/bin/bash', [script], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => app.quit(), 300);
    return { ok: true };
  } catch (e) {
    updating = false;
    return { ok: false, error: String(e?.message ?? e) };
  }
}

ipcMain.handle('app:version', () => appVersion());
// light / dark for every window (pages follow prefers-color-scheme, which follows nativeTheme)
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json');
function loadPrefs() { try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')); } catch { return {}; } }
ipcMain.handle('app:getTheme', () => loadPrefs().theme || 'system');
ipcMain.handle('app:setTheme', (_e, t) => {
  const theme = t === 'light' || t === 'dark' ? t : 'system';
  nativeTheme.themeSource = theme;
  try { fs.writeFileSync(prefsFile(), JSON.stringify({ ...loadPrefs(), theme })); } catch { /* ignore */ }
});
ipcMain.handle('app:update', () => appUpdate());
ipcMain.handle('app:releasePage', async () => { try { shell.openExternal((await latestRelease()).page); } catch { shell.openExternal(`https://github.com/${REPO}/releases/latest`); } });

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
  servers: loadServers().map((s) => ({ ...s, savedPassword: !!loadSecrets()[s.id], open: isOpen(s.id) })), sshHosts: sshHosts(),
  local: { open: isOpen('local'), claude: hasCli('claude'), codex: hasCli('codex') },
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
  // a different host is a different login: drop the connection and the stored password
  const before = list.find((x) => x.id === clean.id);
  if (before && before.host !== clean.host) { hub?.close(clean.id); forgetSecrets(clean.id); }
  if (clean.type === 'url' && !/^https?:\/\//.test(clean.url)) throw new Error('URL은 http(s)://로 시작해야 합니다');
  const i = list.findIndex((x) => x.id === clean.id);
  if (i >= 0) list[i] = clean; else list.push(clean);
  saveServers(list);
  return clean;
}));
function forgetSecrets(id) {
  const all = loadSecrets();
  if (all[id]) { delete all[id]; saveSecrets(all); }
}
ipcMain.handle('servers:remove', guard(async (id) => {
  saveServers(loadServers().filter((s) => s.id !== id));
  hub?.close(id);
  forgetSecrets(id);
  conns.get(id)?.window?.close();
  conns.delete(id);
}));
ipcMain.handle('servers:forget', guard(async (id) => { forgetSecrets(id); }));
ipcMain.handle('servers:answer', guard(async (reqId, answer, save) => {
  const r = asks.get(reqId);
  asks.delete(reqId);
  r?.(answer == null ? null : { answer: String(answer), save: !!save });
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
  const theme = loadPrefs().theme;
  if (theme === 'light' || theme === 'dark') nativeTheme.themeSource = theme;
  buildMenu();
  checkKeychain();
  showLauncher();
  reportFailedUpdate();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) showLauncher(); });
});

// keep running in the dock on macOS like other Mac apps; agents keep working
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  try { hub?.closeAll(); } catch { /* ignore */ }
  try { localServer?.proc.kill('SIGTERM'); } catch { /* ignore */ }
});
