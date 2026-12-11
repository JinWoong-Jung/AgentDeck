// Keeping AgentDeck and the agent CLIs up to date from the web UI.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentKind, UpdateStatus } from '../../shared/types.js';
import type { AgentDriver } from './adapters/base.js';
import { run } from './bins.js';

export class Updater {
  running: string | null = null;
  log = '';
  private fetchedAt = 0;

  constructor(
    private root: string,
    private drivers: Record<AgentKind, AgentDriver>,
    /** restart agent processes of a kind so they use the new binary */
    private reloadAgent: (kind: AgentKind) => void,
    /** restart the AgentDeck server itself */
    private restartSelf: () => void,
  ) {}

  version(): string {
    try { return JSON.parse(readFileSync(join(this.root, 'package.json'), 'utf8')).version; } catch { return '?'; }
  }

  private get isGit() { return existsSync(join(this.root, '.git')); }

  private async git(args: string[], timeout = 20000) {
    return run('git', ['-C', this.root, ...args], { timeout });
  }

  async status(refresh = false): Promise<UpdateStatus> {
    const ad: UpdateStatus['agentdeck'] = { current: this.version(), canUpdate: false };
    if (process.env.AGENTDECK_DESKTOP) {
      ad.note = 'Mac 앱에 포함된 서버입니다. 앱을 업데이트하면 같이 바뀝니다.';
    } else if (!this.isGit) {
      ad.note = 'git으로 받은 폴더가 아니어서 여기서 업데이트할 수 없습니다';
    } else {
      ad.commit = (await this.git(['rev-parse', '--short', 'HEAD'])).out;
      if (refresh || Date.now() - this.fetchedAt > 5 * 60_000) {
        const f = await this.git(['fetch', '--quiet'], 30000);
        if (f.code === 0) this.fetchedAt = Date.now();
      }
      const behind = await this.git(['rev-list', '--count', 'HEAD..@{u}']);
      if (behind.code === 0) {
        ad.behind = Number(behind.out) || 0;
        const up = await this.git(['rev-parse', '--short', '@{u}']);
        if (up.code === 0) ad.latest = up.out;
      } else {
        ad.note = '원격 저장소(upstream)를 확인하지 못했습니다';
      }
      ad.canUpdate = (ad.behind ?? 0) > 0;
    }
    const [claude, codex] = await Promise.all([
      this.drivers.claude.version?.() ?? Promise.resolve({ current: '?', canUpdate: false }),
      this.drivers.codex.version?.() ?? Promise.resolve({ current: '?', canUpdate: false }),
    ]);
    return { agentdeck: ad, claude, codex, running: this.running ?? undefined, log: this.log || undefined };
  }

  async update(target: 'agentdeck' | AgentKind): Promise<void> {
    if (this.running) throw new Error(`${this.running} 업데이트가 이미 진행 중입니다`);
    this.running = target;
    this.log = '';
    const step = async (label: string, cmd: string, args: string[], cwd?: string) => {
      this.log += `$ ${label}\n`;
      const r = await run(cmd, args, { cwd, timeout: 10 * 60_000 });
      this.log += (r.out ? r.out.slice(-4000) + '\n' : '');
      if (r.code !== 0) throw new Error(`${label} 실패`);
    };
    try {
      if (target === 'agentdeck') {
        if (!this.isGit || process.env.AGENTDECK_DESKTOP) throw new Error('여기서는 업데이트할 수 없습니다');
        await step('git pull --ff-only', 'git', ['-C', this.root, 'pull', '--ff-only']);
        await step('npm install', 'npm', ['install', '--no-audit', '--no-fund'], this.root);
        await step('npm install (web)', 'npm', ['install', '--no-audit', '--no-fund'], join(this.root, 'web'));
        await step('npm run build', 'npm', ['run', 'build'], this.root);
        this.log += '서버를 다시 시작합니다…\n';
        setTimeout(this.restartSelf, 500);
      } else {
        const d = this.drivers[target];
        if (!d.update) throw new Error('업데이트할 수 없습니다');
        this.log += `$ ${target} 업데이트\n`;
        this.log += (await d.update()).slice(-4000) + '\n';
        this.reloadAgent(target);
        this.log += '완료. 실행 중이던 세션은 지금 턴이 끝나면 새 버전으로 다시 시작합니다.\n';
      }
    } catch (e: any) {
      this.log += `오류: ${e?.message ?? e}\n`;
      throw e;
    } finally {
      this.running = null;
    }
  }
}
