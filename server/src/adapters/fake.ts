// Development-only scripted agent (AGENTDECK_FAKE_AGENTS=1). Lets the UI be exercised
// end to end without API access: streaming text, tools, approvals, questions, plans, diffs.
import { randomUUID } from 'node:crypto';
import type { AccountState, LoginFlow, AgentUsage, AgentInfo, AgentKind, EventBody, ExistingSession, SessionMeta } from '../../../shared/types.js';
import type { AgentDriver, AgentRuntime, AgentSink, Attachment, PermissionAnswer } from './base.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeRuntime implements AgentRuntime {
  private waiting = new Map<string, (a: PermissionAnswer) => void>();
  private stop = false;
  private busy = false;
  private queue: string[] = [];
  constructor(private meta: SessionMeta, private sink: AgentSink) {}

  private async stream(itemId: string, text: string, kind: 'assistant' | 'reasoning' = 'assistant') {
    for (const chunk of text.match(/.{1,6}/gs) ?? []) {
      if (this.stop) return;
      this.sink.emit(kind === 'assistant' ? { kind: 'assistant_delta', itemId, text: chunk } : { kind: 'reasoning_delta', itemId, text: chunk });
      await sleep(18);
    }
    this.sink.emit(kind === 'assistant' ? { kind: 'assistant_message', itemId, text } : { kind: 'reasoning', itemId, text });
  }

  private ask(body: Extract<EventBody, { kind: 'permission_request' }>): Promise<PermissionAnswer> {
    return new Promise((res) => {
      this.waiting.set(body.reqId, res);
      this.sink.emit(body);
      this.sink.setState('waiting');
    });
  }

  async send(text: string, _images: Attachment[]) {
    if (this.busy) { this.queue.push(text); return; }
    this.busy = true; this.stop = false;
    const me = this.sink.team.self();
    if (me && (!me.isLead || /^\[.*(보고|결과)/.test(text) || /위임|팀/.test(text))) {
      await this.teamTurn(text, me.isLead || me.hasReports);
      this.busy = false;
      this.sink.setState('idle');
      const next = this.queue.shift();
      if (next !== undefined) this.send(next, []);
      return;
    }
    if (!this.meta.agentSessionId) {
      this.meta.agentSessionId = randomUUID();
      this.sink.patchMeta({ agentSessionId: this.meta.agentSessionId, model: this.meta.agent === 'claude' ? 'opus' : 'gpt-6.2-sol', slashCommands: ['compact', 'review', 'init', 'cost'] });
    }
    const t0 = Date.now();
    this.sink.emit({ kind: 'turn_start' });
    this.sink.setState('running');
    try {
      await this.stream(randomUUID(), '사용자가 테스트 실패 원인을 찾아 달라고 했다. 먼저 저장소 구조와 테스트 스크립트를 확인하자.', 'reasoning');
      this.sink.emit({ kind: 'plan', steps: [
        { text: '저장소 구조 파악', status: 'inProgress' }, { text: '실패하는 테스트 재현', status: 'pending' }, { text: '수정 및 검증', status: 'pending' },
      ] });
      await this.stream(randomUUID(), `좋습니다. **${text.slice(0, 40)}** 작업을 시작할게요. 먼저 프로젝트 구조를 살펴보겠습니다.`);
      for (const [cmd, out] of [['ls -la', 'total 48\ndrwxr-xr-x  8 user user 4096 .\n-rw-r--r--  1 user user  812 package.json\ndrwxr-xr-x  4 user user 4096 src\ndrwxr-xr-x  2 user user 4096 test'], ['cat package.json', '{\n  "name": "demo",\n  "scripts": { "test": "node --test" }\n}'], ['grep -rn "parseDate" src', 'src/date.ts:3:export function parseDate(s: string) {\nsrc/app.ts:12:  const d = parseDate(input);']]) {
        const id = randomUUID();
        this.sink.emit({ kind: 'tool_start', itemId: id, tool: cmd.startsWith('grep') ? 'search' : 'bash', name: this.meta.agent === 'claude' ? (cmd.startsWith('grep') ? 'Grep' : 'Bash') : 'shell', title: cmd, input: { command: cmd } });
        for (const line of out.split('\n')) { this.sink.emit({ kind: 'tool_output_delta', itemId: id, text: line + '\n' }); await sleep(60); }
        this.sink.emit({ kind: 'tool_end', itemId: id, ok: true, output: out, exitCode: 0, durationMs: 180 });
      }
      this.sink.emit({ kind: 'plan', steps: [
        { text: '저장소 구조 파악', status: 'completed' }, { text: '실패하는 테스트 재현', status: 'completed' }, { text: '수정 및 검증', status: 'inProgress' },
      ] });
      const testId = randomUUID();
      const runAns = await this.ask({ kind: 'permission_request', reqId: randomUUID(), type: 'tool', tool: 'bash', name: this.meta.agent === 'claude' ? 'Bash' : 'shell', title: '명령 실행을 허용할까요?', detail: 'npm test', input: { command: 'npm test' }, canAllowSession: true });
      if (runAns.choice !== 'deny') {
        this.sink.setState('running');
        this.sink.emit({ kind: 'tool_start', itemId: testId, tool: 'bash', name: this.meta.agent === 'claude' ? 'Bash' : 'shell', title: 'npm test', input: { command: 'npm test' } });
        const out = '> demo@1.0.0 test\n> node --test\n\n✖ parseDate handles ISO week (2.1ms)\n  AssertionError: expected 2026-12-07, got 2026-12-14\n\nℹ tests 12  pass 11  fail 1';
        for (const line of out.split('\n')) { this.sink.emit({ kind: 'tool_output_delta', itemId: testId, text: line + '\n' }); await sleep(90); }
        this.sink.emit({ kind: 'tool_end', itemId: testId, ok: false, output: out, exitCode: 1, durationMs: 2140 });
      } else {
        this.sink.setState('running');
        await this.stream(randomUUID(), runAns.message ? `알겠습니다: "${runAns.message}"` : '테스트 실행이 거부되어 코드만 읽고 진행하겠습니다.');
      }
      const diff = '@@ -1,6 +1,7 @@\n export function parseDate(s: string) {\n-  const d = new Date(s);\n-  return addDays(d, 7);\n+  const d = new Date(s);\n+  // ISO weeks start on Monday\n+  return startOfIsoWeek(d);\n }\n';
      const editReq = randomUUID();
      const editAns = await this.ask({
        kind: 'permission_request', reqId: editReq, type: 'tool', tool: 'edit', name: this.meta.agent === 'claude' ? 'Edit' : 'apply_patch',
        title: this.meta.agent === 'claude' ? 'Claude wants to edit src/date.ts' : '파일 수정을 허용할까요?', detail: 'src/date.ts',
        diffs: [{ path: 'src/date.ts', kind: 'update', diff }], canAllowSession: true,
      });
      this.sink.setState('running');
      if (editAns.choice !== 'deny') {
        const id = randomUUID();
        this.sink.emit({ kind: 'tool_start', itemId: id, tool: 'edit', name: this.meta.agent === 'claude' ? 'Edit' : 'apply_patch', title: 'src/date.ts', diffs: [{ path: 'src/date.ts', kind: 'update', diff }] });
        await sleep(200);
        this.sink.emit({ kind: 'tool_end', itemId: id, ok: true, diffs: [{ path: 'src/date.ts', kind: 'update', diff }] });
      }
      if (/질문|question/i.test(text)) {
        const a = await this.ask({
          kind: 'permission_request', reqId: randomUUID(), type: 'question', title: `${this.meta.agent === 'claude' ? 'Claude' : 'Codex'}가 질문합니다`,
          questions: [{ id: 'q1', header: '범위', question: '다른 날짜 함수도 같이 정리할까요?', options: [{ label: '이번 버그만', description: '변경 범위를 최소화합니다' }, { label: '관련 함수 전부', description: 'formatDate, diffDays까지 정리합니다' }], allowOther: true }],
        });
        this.sink.setState('running');
        await this.stream(randomUUID(), `답변 확인: ${JSON.stringify(a.answers ?? {})}`);
      }
      this.sink.emit({ kind: 'plan', steps: [
        { text: '저장소 구조 파악', status: 'completed' }, { text: '실패하는 테스트 재현', status: 'completed' }, { text: '수정 및 검증', status: 'completed' },
      ] });
      await this.stream(randomUUID(), '원인을 찾았습니다.\n\n- `parseDate`가 ISO 주 시작일(월요일) 대신 **7일 뒤**를 돌려주고 있었습니다.\n- `startOfIsoWeek`로 바꿔 수정했습니다.\n\n```ts\nreturn startOfIsoWeek(d);\n```\n\n| 항목 | 결과 |\n|---|---|\n| 테스트 | 12/12 통과 |\n| 변경 파일 | `src/date.ts` |');
      this.sink.emit({ kind: 'turn_end', status: this.stop ? 'interrupted' : 'completed', durationMs: Date.now() - t0, costUsd: this.meta.agent === 'claude' ? 0.0421 : undefined, inputTokens: 18200, outputTokens: 1240 });
    } catch (e: any) {
      this.sink.emit({ kind: 'turn_end', status: 'failed', error: String(e?.message ?? e) });
    }
    this.busy = false;
    this.sink.setState('idle');
    const next = this.queue.shift();
    if (next !== undefined) this.send(next, []);
  }

  private tool(name: string, title: string, output: string) {
    const id = randomUUID();
    this.sink.emit({ kind: 'tool_start', itemId: id, tool: name.startsWith('팀') ? 'mcp' : 'bash', name, title });
    this.sink.emit({ kind: 'tool_end', itemId: id, ok: true, output });
  }

  /** scripted team behaviour: the lead hands work out, sub-agents do it and report back */
  private async teamTurn(text: string, isLead: boolean) {
    const t0 = Date.now();
    this.sink.emit({ kind: 'turn_start' });
    this.sink.setState('running');
    if (isLead && /^\[[^\]]+ (보고|결과)/.test(text)) {
      const who = text.match(/^\[(.+?) (보고|결과)/)?.[1] ?? '팀원';
      await sleep(600);
      await this.stream(randomUUID(), `${who}의 결과를 확인했습니다. 논문 초안에 반영하겠습니다.`);
    } else if (isLead) {
      const self = this.sink.team.self();
      const members = this.sink.team.members().filter((m) => m.managerId === self?.id);
      this.tool('팀 · 상태 확인', '', members.map((m) => `${m.name}: ${m.role ?? ''}`).join('\n'));
      await this.stream(randomUUID(), `팀원 ${members.length}명에게 작업을 나눠 맡기겠습니다.`);
      for (const m of members) {
        await sleep(500);
        const msg = `${m.role ?? '작업'} 진행해 주세요: ${text.slice(0, 40)}`;
        const r = await this.sink.team.delegate(m.name, msg, false);
        this.tool('팀 · 작업 맡기기', `${m.name} · ${msg}`, r);
      }
      await this.stream(randomUUID(), '모두 맡겼습니다. 결과가 오면 정리할게요.');
    } else {
      const me = this.sink.team.self();
      await this.stream(randomUUID(), `${me?.role ?? '맡은 일'}을 시작합니다.`, 'reasoning');
      for (let i = 0; i < 3 && !this.stop; i++) {
        await sleep(900 + Math.random() * 900);
        this.tool(this.meta.agent === 'claude' ? 'Bash' : 'shell', ['ls figures/', 'python make_fig.py --fig 3', 'git diff --stat'][i], 'ok');
      }
      await this.stream(randomUUID(), `${me?.role ?? '작업'} 완료했습니다.\n\n- 요청: ${text.slice(0, 60)}\n- 결과: 파일 2개 수정, 확인 완료`);
    }
    this.sink.emit({ kind: 'turn_end', status: this.stop ? 'interrupted' : 'completed', durationMs: Date.now() - t0 });
  }

  async interrupt() {
    this.queue = [];
    this.stop = true;
    for (const [reqId, res] of this.waiting) { this.sink.emit({ kind: 'permission_resolved', reqId, decision: 'cancelled' }); res({ choice: 'deny' }); }
    this.waiting.clear();
  }

  answer(reqId: string, ans: PermissionAnswer) {
    const r = this.waiting.get(reqId);
    if (!r) return false;
    this.waiting.delete(reqId);
    this.sink.emit({ kind: 'permission_resolved', reqId, decision: ans.choice });
    r(ans);
    return true;
  }

  async setMode(mode: string) { this.meta.mode = mode; this.sink.patchMeta({ mode }); }
  async setModel(model: string) { this.meta.model = model; this.sink.patchMeta({ model }); }
  async setEffort(effort: string) { this.meta.effort = effort || undefined; this.sink.patchMeta({ effort: effort || undefined }); }
  close() { this.interrupt(); }
}

export class FakeDriver implements AgentDriver {
  constructor(public kind: AgentKind, private real: AgentDriver) {}
  async info(): Promise<AgentInfo> {
    const r = await this.real.info().catch(() => null);
    return {
      agent: this.kind, available: true, version: 'fake',
      models: r?.models?.length ? r.models : [{ id: '', label: 'Default', isDefault: true }],
      efforts: r?.efforts,
      modes: r?.modes ?? [], defaultMode: r?.defaultMode ?? 'default',
    };
  }
  create(meta: SessionMeta, sink: AgentSink) { return new FakeRuntime(meta, sink); }
  async listExisting(cwd?: string): Promise<ExistingSession[]> {
    return [{ agent: this.kind, id: randomUUID(), title: 'tmux에서 쓰던 세션 (예시)', cwd: cwd ?? '/', updatedAt: Date.now() - 3600_000, gitBranch: 'main' }];
  }
  async loadHistory(): Promise<EventBody[]> {
    return [{ kind: 'user_message', text: '이전 대화 예시' }, { kind: 'assistant_message', itemId: 'h1', text: '이전에 이렇게 답했습니다.' }];
  }
  // following transcripts works on the real files, so it can be tried with fake agents too
  async commands() {
    return this.kind === 'claude'
      ? [{ name: 'compact', description: 'Free up context by summarizing the conversation', hint: '<optional custom summarization instructions>' }, { name: 'context', description: 'Show current context usage' }, { name: 'code-review', description: 'Review the current diff', hint: '[low|medium|high]' }]
      : [{ name: 'compact', description: '대화를 요약해 컨텍스트를 비웁니다' }, { name: 'review', description: '코드 리뷰', hint: '[base <branch>]' }];
  }
    transcriptPath(id: string, cwd: string) { return this.real.transcriptPath?.(id, cwd) ?? Promise.resolve(null); }
  readTranscript(id: string, cwd: string, cursor?: string) {
    return this.real.readTranscript?.(id, cwd, cursor) ?? Promise.resolve({ events: [], cursor: cursor ?? '0' });
  }
  async usage(): Promise<AgentUsage> {
    const h = 3600_000;
    return this.kind === 'claude'
      ? { agent: 'claude', plan: 'max', updatedAt: Date.now(), windows: [
        { label: '5시간', usedPercent: 37, resetsAt: Date.now() + 2.3 * h },
        { label: '주간', usedPercent: 64, resetsAt: Date.now() + 3.4 * 24 * h },
        { label: '주간 · Opus', usedPercent: 81, resetsAt: Date.now() + 3.4 * 24 * h },
      ] }
      : { agent: 'codex', plan: 'pro', updatedAt: Date.now(), windows: [
        { label: '5시간', usedPercent: 12, resetsAt: Date.now() + 4.1 * h },
        { label: '주간', usedPercent: 93, resetsAt: Date.now() + 1.2 * 24 * h },
      ] };
  }
  // a pretend account: sign out, then in with any code (Claude) or by waiting (Codex)
  private signedIn = true;
  private flow: LoginFlow | null = null;
  async account(): Promise<AccountState> {
    return this.signedIn
      ? { agent: this.kind, loggedIn: true, email: this.kind === 'claude' ? 'jinwoong@example.com' : 'jinwoong@example.com', plan: this.kind === 'claude' ? 'max' : 'pro', method: this.kind === 'claude' ? 'claude.ai' : 'ChatGPT', login: this.flow ?? undefined }
      : { agent: this.kind, loggedIn: false, login: this.flow ?? undefined };
  }
  async login(): Promise<LoginFlow> {
    this.flow = this.kind === 'claude'
      ? { url: 'https://example.com/fake-claude-login', needsCode: true, startedAt: Date.now() }
      : { url: 'https://example.com/fake-device', userCode: 'ABCD-1234', needsCode: false, startedAt: Date.now() };
    if (this.kind === 'codex') { const f = this.flow; setTimeout(() => { f.done = true; this.signedIn = true; }, 4000); }
    return this.flow;
  }
  async loginCode(code: string) {
    if (!this.flow) throw new Error('진행 중인 로그인이 없습니다');
    if (code.trim() !== 'ok') { this.flow.error = "That doesn't look like the full code."; return; }
    this.flow.done = true; this.flow.error = undefined; this.signedIn = true;
  }
  cancelLogin() { this.flow = null; }
  async logout() { this.signedIn = false; this.flow = null; }
  shutdown() { this.real.shutdown(); }
}
