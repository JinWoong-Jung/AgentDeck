// Settings that used to need a terminal on the server: an HTTPS address through Tailscale (for phones)
// and starting AgentDeck again after the server reboots (a systemd user service).
// A sudo password, when one is needed, is passed to sudo once and never stored.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { which } from './bins.js';

export interface RemoteStatus {
  /** the server inside the Mac app ("This Mac"): neither applies */
  bundled: boolean;
  tailscale: { installed: boolean; running: boolean; dnsName?: string; serveUrl?: string; error?: string };
  autostart: { available: boolean; enabled: boolean; linger: boolean; underSystemd: boolean; note?: string };
}

function sh(cmd: string, args: string[], o: { input?: string; timeout?: number } = {}): Promise<{ code: number; out: string; stdout: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env };
    // systemctl --user needs the user's runtime dir, which a process started over SSH may not have
    if (!env.XDG_RUNTIME_DIR && process.getuid) env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
    let p;
    try { p = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e: any) { resolve({ code: 127, out: String(e?.message ?? e), stdout: '' }); return; }
    let stdout = '', stderr = '';
    const t = setTimeout(() => p.kill(), o.timeout ?? 20000);
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: 127, out: String(e.message), stdout: '' }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? 1, out: `${stdout}${stderr}`.trim(), stdout }); });
    p.stdin.end(o.input ?? '');
  });
}

/** run as root through sudo with the given password (read from stdin, no prompt) */
const sudo = (password: string, cmd: string, args: string[]) => sh('sudo', ['-S', '-p', '', '--', cmd, ...args], { input: `${password}\n`, timeout: 30000 });
const sudoRefused = (out: string) => /incorrect password|sorry, try again|is not in the sudoers|not allowed to run sudo|no password was provided/i.test(out);
const denied = (out: string) => /access denied|permission denied|operation not permitted|use 'sudo|must be root|requires root|not allowed|--operator/i.test(out);

export class RemoteAccess {
  constructor(private port: number, private root: string, private setPublicUrl: (url: string) => void) {}

  async status(): Promise<RemoteStatus> {
    return { bundled: !!process.env.AGENTDECK_DESKTOP, tailscale: await this.tailscale(), autostart: await this.autostartState() };
  }

  private async tailscale(): Promise<RemoteStatus['tailscale']> {
    if (!which('tailscale')) return { installed: false, running: false };
    const st = await sh('tailscale', ['status', '--json']);
    let dnsName: string | undefined, running = false;
    try {
      const j = JSON.parse(st.stdout);
      running = j.BackendState === 'Running';
      dnsName = String(j.Self?.DNSName ?? '').replace(/\.$/, '') || undefined;
    } catch { return { installed: true, running: false, error: st.out.split('\n')[0] }; }
    let serveUrl: string | undefined;
    const sv = await sh('tailscale', ['serve', 'status', '--json']);
    try {
      const web = JSON.parse(sv.stdout || '{}').Web ?? {};
      for (const [hostPort, v] of Object.entries<any>(web)) {
        const proxies = Object.values<any>(v?.Handlers ?? {}).map((h) => String(h?.Proxy ?? ''));
        if (proxies.some((x) => new RegExp(`(127\\.0\\.0\\.1|localhost):${this.port}/?$`).test(x))) {
          const [host, port] = hostPort.split(':');
          serveUrl = `https://${host}${port && port !== '443' ? `:${port}` : ''}`;
        }
      }
    } catch { /* no serve config */ }
    return { installed: true, running, dnsName, serveUrl };
  }

  /** `tailscale serve`: https://<machine>.<tailnet>.ts.net reaches this server inside the tailnet only (never funnel) */
  async serve(password?: string): Promise<{ ok: boolean; url?: string; needsSudo?: boolean; error?: string }> {
    const ts = await this.tailscale();
    if (!ts.installed) return { ok: false, error: '이 서버에 Tailscale이 설치되어 있지 않습니다' };
    if (!ts.running) return { ok: false, error: 'Tailscale이 꺼져 있거나 로그인되어 있지 않습니다' };
    if (ts.serveUrl) { this.setPublicUrl(ts.serveUrl); return { ok: true, url: ts.serveUrl }; }
    const args = ['serve', '--bg', String(this.port)];
    let r = await sh('tailscale', args, { timeout: 30000 });
    if (r.code !== 0 && denied(r.out)) {
      if (!password) return { ok: false, needsSudo: true, error: '이 계정에는 Tailscale 설정 권한이 없습니다. sudo 비밀번호가 있으면 넣어 주세요' };
      r = await sudo(password, 'tailscale', args);
      if (r.code !== 0 && sudoRefused(r.out)) return { ok: false, needsSudo: true, error: 'sudo 비밀번호가 맞지 않거나 이 계정은 sudo를 쓸 수 없습니다' };
    }
    if (r.code !== 0) return { ok: false, error: r.out.split('\n').slice(-3).join('\n') || 'tailscale serve에 실패했습니다' };
    const after = await this.tailscale();
    const url = after.serveUrl ?? (after.dnsName ? `https://${after.dnsName}` : undefined);
    if (url) this.setPublicUrl(url);
    console.log(`[remote] tailscale serve: ${url ?? '(주소 확인 못 함)'}`);
    return { ok: true, url };
  }

  private unitFile() { return join(homedir(), '.config', 'systemd', 'user', 'agentdeck.service'); }

  private async autostartState(): Promise<RemoteStatus['autostart']> {
    const underSystemd = !!process.env.INVOCATION_ID;
    if (!which('systemctl')) return { available: false, enabled: false, linger: false, underSystemd, note: '이 서버에는 systemd가 없습니다' };
    const en = await sh('systemctl', ['--user', 'is-enabled', 'agentdeck']);
    if (/failed to connect|no medium|not been booted/i.test(en.out)) return { available: false, enabled: false, linger: false, underSystemd, note: '이 계정의 systemd 사용자 서비스에 연결할 수 없습니다' };
    const lg = await sh('loginctl', ['show-user', userInfo().username, '--property=Linger', '--value']);
    return { available: true, enabled: en.stdout.trim() === 'enabled', linger: lg.stdout.trim() === 'yes', underSystemd };
  }

  /** a systemd user service that starts AgentDeck at boot (with linger: without anyone logged in) */
  async autostart(enable: boolean, password?: string): Promise<{ ok: boolean; needsSudo?: boolean; error?: string; note?: string }> {
    const st = await this.autostartState();
    if (!st.available) return { ok: false, error: st.note };
    if (!enable) {
      await sh('systemctl', ['--user', 'disable', 'agentdeck']);
      // the running server keeps running; only the next boot changes
      if (!st.underSystemd && existsSync(this.unitFile())) { try { unlinkSync(this.unitFile()); } catch { /* ignore */ } }
      await sh('systemctl', ['--user', 'daemon-reload']);
      return { ok: true };
    }
    const esc = (v: string) => v.replace(/%/g, '%%').replace(/"/g, '\\"');
    const unit = [
      '# written by AgentDeck (Settings → Server → start after reboot)',
      '[Unit]', 'Description=AgentDeck', 'After=network-online.target', '',
      '[Service]', 'Type=simple',
      `WorkingDirectory=${esc(this.root)}`,
      `ExecStart="${esc(process.execPath)}" server/dist/server/src/index.js`,
      'Restart=on-failure', 'RestartSec=3',
      // agents get the same PATH as now (conda, nvm, ...)
      `Environment="PATH=${esc(process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin')}"`,
      '', '[Install]', 'WantedBy=default.target', '',
    ].join('\n');
    mkdirSync(join(homedir(), '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(this.unitFile(), unit);
    await sh('systemctl', ['--user', 'daemon-reload']);
    const en = await sh('systemctl', ['--user', 'enable', 'agentdeck']);
    if (en.code !== 0) return { ok: false, error: en.out.split('\n').slice(-2).join('\n') };
    if (st.linger) return { ok: true };
    // linger: start user services at boot even when nobody is logged in
    let lg = await sh('loginctl', ['enable-linger', userInfo().username]);
    if (lg.code !== 0) {
      if (!password) return { ok: false, needsSudo: true, error: '켜 두었습니다. 다만 아무도 로그인하지 않은 채 재부팅되면 켜지지 않으니, sudo 비밀번호가 있으면 넣어 주세요' };
      lg = await sudo(password, 'loginctl', ['enable-linger', userInfo().username]);
      if (lg.code !== 0) return { ok: false, needsSudo: sudoRefused(lg.out), error: sudoRefused(lg.out) ? 'sudo 비밀번호가 맞지 않거나 이 계정은 sudo를 쓸 수 없습니다' : lg.out.split('\n').slice(-2).join('\n') };
    }
    console.log('[remote] start after reboot: on');
    return { ok: true };
  }
}
