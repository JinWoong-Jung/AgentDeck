// SSH to AgentDeck servers with the system ssh and ~/.ssh/config.
// Each server gets one master connection: a password, a one-time code or a new host key is asked once,
// through the app (SSH_ASKPASS), and every later command and the port forward ride on that connection.
// A server that takes an SSH key never asks anything.
// No Electron in here, so it can be tried with plain node.
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// the helper ssh runs for each question: it hands the question to the app and prints the answer
const HELPER = `const net = require('node:net');
const s = net.connect(process.env.AGENTDECK_ASKPASS_SOCK);
let buf = '';
s.on('connect', () => s.write(JSON.stringify({ token: process.env.AGENTDECK_ASKPASS_TOKEN, id: process.env.AGENTDECK_ASKPASS_ID, prompt: process.argv.slice(2).join(' ') }) + '\\n'));
s.on('data', (d) => { buf += d; });
s.on('end', () => {
  try { const r = JSON.parse(buf); if (typeof r.answer === 'string') { process.stdout.write(r.answer + '\\n'); process.exit(0); } } catch {}
  process.exit(1);
});
s.on('error', () => process.exit(1));
`;

/** what kind of question ssh is asking */
function classify(prompt) {
  if (/\(yes\/no/i.test(prompt)) return 'hostkey';
  if (/please type 'yes'/i.test(prompt)) return 'retype';
  if (/passphrase/i.test(prompt)) return 'passphrase';
  if (/password/i.test(prompt)) return 'password';
  return 'other'; // one-time codes, Duo, ...
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const alive = (p) => p.exitCode === null && p.signalCode === null;

const tidy = (s) => String(s || '').split('\n')
  .filter((l) => l.trim() && !/^Warning: Permanently added/.test(l)).join('\n').trim();

class SshHub {
  /**
   * @param {object} o
   * @param {string} o.helperDir  where the askpass helper is written
   * @param {string} o.nodeBin    runs the helper (process.execPath; inside Electron with ELECTRON_RUN_AS_NODE)
   * @param {(q: {id: string, host: string, prompt: string, kind: string}) => Promise<string|null>} o.ask
   *        asks the user; null means cancelled
   * @param {(id: string, prompt: string) => string|null|Promise<string|null>} [o.saved]  a stored answer for this prompt
   * @param {(id: string, prompt: string, answer: string) => void|Promise<void>} [o.store] called after a stored-for-later answer worked
   */
  constructor(o) {
    this.o = o;
    this.masters = new Map();   // id -> { proc, sock, host, forwards: Map<remotePort, localPort> }
    this.pending = new Map();   // id -> Promise
    this.attempts = new Map();  // id -> { tried:Set, asked:number, cancelled, toStore: [] }
    this.token = crypto.randomBytes(18).toString('hex');
    const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
    // short: unix socket paths are limited to about 100 characters
    this.sockDir = path.join(base, `agentdeck-${process.getuid ? process.getuid() : 'u'}`);
    fs.mkdirSync(this.sockDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.sockDir, 0o700); } catch { /* ignore */ }
    fs.mkdirSync(o.helperDir, { recursive: true });
    this.helperJs = path.join(o.helperDir, 'askpass.cjs');
    this.helperSh = path.join(o.helperDir, 'askpass.sh');
    fs.writeFileSync(this.helperJs, HELPER);
    fs.writeFileSync(this.helperSh, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shq(o.nodeBin)} ${shq(this.helperJs)} "$@"\n`, { mode: 0o700 });
    fs.chmodSync(this.helperSh, 0o700);
    this.askSock = path.join(this.sockDir, `ask-${process.pid}.sock`);
    try { fs.unlinkSync(this.askSock); } catch { /* none */ }
    this.server = net.createServer((c) => this.onAsk(c));
    this.server.listen(this.askSock);
    try { fs.chmodSync(this.askSock, 0o600); } catch { /* ignore */ }
  }

  sockFor(id) {
    return path.join(this.sockDir, crypto.createHash('sha1').update(id).digest('hex').slice(0, 12));
  }

  onAsk(c) {
    let buf = '';
    c.on('data', async (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      let q;
      try { q = JSON.parse(buf.slice(0, buf.indexOf('\n'))); } catch { c.end('{}'); return; }
      if (q.token !== this.token) { c.end('{}'); return; }
      const answer = await this.answer(q.id, String(q.prompt || '')).catch(() => null);
      c.end(JSON.stringify({ answer }));
    });
    c.on('error', () => {});
  }

  async answer(id, prompt) {
    const m = this.masters.get(id);
    const a = this.attempts.get(id);
    if (!m || !a || a.cancelled) return null;
    const kind = classify(prompt);
    // ssh repeats a question it did not like; stop instead of looping
    if (kind === 'retype' || ++a.asked > 8) { a.cancelled = true; return null; }
    if (kind === 'password' || kind === 'passphrase') {
      const saved = await Promise.resolve(this.o.saved?.(id, prompt)).catch(() => null);
      if (saved && !a.tried.has(prompt)) { a.tried.add(prompt); return saved; }
    }
    a.tried.add(prompt);
    const r = await this.o.ask({ id, host: m.host, prompt: prompt.trim(), kind });
    if (r == null) { a.cancelled = true; return null; }
    const answer = typeof r === 'string' ? r : r.answer;
    if (typeof r === 'object' && r.save && (kind === 'password' || kind === 'passphrase')) a.toStore.push([prompt, answer]);
    return answer;
  }

  /** whether the master connection is up */
  check(id) {
    const m = this.masters.get(id);
    if (!m || !alive(m.proc)) return Promise.resolve(false);
    return new Promise((resolve) => {
      execFile('ssh', ['-S', m.sock, '-O', 'check', m.host], { timeout: 5000 }, (err) => resolve(!err));
    });
  }

  /** connect (asking what is needed) unless already connected */
  async ensure(id, host) {
    const cur = this.masters.get(id);
    if (cur && cur.host === host && (await this.check(id))) return;
    if (this.pending.has(id)) return this.pending.get(id);
    const p = this.start(id, host).finally(() => this.pending.delete(id));
    this.pending.set(id, p);
    return p;
  }

  async start(id, host) {
    this.close(id);
    const sock = this.sockFor(id);
    try { fs.unlinkSync(sock); } catch { /* none */ }
    const attempt = { tried: new Set(), asked: 0, cancelled: false, toStore: [] };
    this.attempts.set(id, attempt);
    const proc = spawn('ssh', [
      '-M', '-S', sock, '-o', 'ControlPersist=no', '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-N', host,
    ], {
      stdio: ['ignore', 'ignore', 'pipe'],
      // no terminal: ssh asks through the helper
      detached: process.platform !== 'win32',
      env: {
        ...process.env, SSH_ASKPASS: this.helperSh, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0',
        AGENTDECK_ASKPASS_SOCK: this.askSock, AGENTDECK_ASKPASS_TOKEN: this.token, AGENTDECK_ASKPASS_ID: id,
      },
    });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    const m = { proc, sock, host, forwards: new Map() };
    this.masters.set(id, m);
    proc.on('exit', () => { if (this.masters.get(id) === m) this.masters.delete(id); });

    const exited = new Promise((r) => proc.on('exit', () => r(false)));
    const up = (async () => {
      // generous: the user may be typing a password or a code
      for (const until = Date.now() + 5 * 60_000; Date.now() < until;) {
        if (!alive(proc)) return false;
        if (await this.check(id)) return true;
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    })();
    const ok = await Promise.race([up, exited]);
    if (!ok) {
      try { proc.kill(); } catch { /* gone */ }
      await new Promise((r) => setTimeout(r, 50));
      if (attempt.cancelled && !attempt.asked) throw new Error('SSH 연결을 취소했습니다');
      const err = tidy(stderr);
      if (attempt.cancelled) throw new Error(`SSH 연결을 취소했습니다${err ? `\n${err}` : ''}`);
      throw new Error(`SSH 접속 실패: ${err || '알 수 없는 오류'}`);
    }
    // a failed save must not fail the connection
    for (const [prompt, answer] of attempt.toStore) await Promise.resolve(this.o.store?.(id, prompt, answer)).catch(() => {});
    attempt.toStore = [];
  }

  /** run a command over the master connection */
  exec(id, command, timeoutMs = 30000) {
    const m = this.masters.get(id);
    if (!m) return Promise.resolve({ code: 255, stdout: '', stderr: '연결되어 있지 않습니다' });
    return new Promise((resolve) => {
      execFile('ssh', ['-S', m.sock, '-o', 'ControlMaster=no', '-o', 'BatchMode=yes', m.host, command], { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: tidy(stderr) }));
    });
  }

  /** a local port that reaches 127.0.0.1:remotePort on the server; lives as long as the master */
  async forward(id, remotePort) {
    const m = this.masters.get(id);
    if (!m) throw new Error('연결되어 있지 않습니다');
    const have = m.forwards.get(remotePort);
    if (have) return have;
    const port = await freePort();
    await new Promise((resolve, reject) => {
      execFile('ssh', ['-S', m.sock, '-O', 'forward', '-L', `${port}:127.0.0.1:${remotePort}`, m.host], { timeout: 10000 },
        (err, _o, stderr) => (err ? reject(new Error(`SSH 터널을 열지 못했습니다. ${tidy(stderr)}`)) : resolve()));
    });
    m.forwards.set(remotePort, port);
    return port;
  }

  /**
   * the same port on this Mac reaches localhost:port on the server, for a sign-in page that sends the
   * browser back to http://localhost:port/… where the server's CLI is waiting. Closed with unforwardSame.
   */
  async forwardSame(id, port) {
    const m = this.masters.get(id);
    if (!m) throw new Error('연결되어 있지 않습니다');
    m.same = m.same || new Set();
    if (m.same.has(port)) return;
    await new Promise((resolve, reject) => {
      execFile('ssh', ['-S', m.sock, '-O', 'forward', '-L', `${port}:localhost:${port}`, m.host], { timeout: 10000 },
        (err, _o, stderr) => (err ? reject(new Error(`이 Mac의 ${port}번 포트를 열지 못했습니다. ${tidy(stderr)}`)) : resolve()));
    });
    m.same.add(port);
  }

  unforwardSame(id, port) {
    const m = this.masters.get(id);
    if (!m?.same?.has(port)) return Promise.resolve();
    m.same.delete(port);
    return new Promise((resolve) => {
      execFile('ssh', ['-S', m.sock, '-O', 'cancel', '-L', `${port}:localhost:${port}`, m.host], { timeout: 10000 }, () => resolve());
    });
  }

  close(id) {
    const m = this.masters.get(id);
    if (!m) return;
    this.masters.delete(id);
    try { m.proc.kill(); } catch { /* gone */ }
    try { fs.unlinkSync(m.sock); } catch { /* gone */ }
  }

  closeAll() {
    for (const id of [...this.masters.keys()]) this.close(id);
    try { this.server.close(); fs.unlinkSync(this.askSock); } catch { /* ignore */ }
  }
}

module.exports = { SshHub, classify, shq };
