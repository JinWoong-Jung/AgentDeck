// Development-only scripted agent (AGENTDECK_FAKE_AGENTS=1). Lets the UI be exercised
// end to end without API access: streaming text, tools, approvals, questions, plans, diffs.
import { randomUUID } from 'node:crypto';
import type { AgentInfo, AgentKind, EventBody, ExistingSession, SessionMeta } from '../../../shared/types.js';
import type { AgentDriver, AgentRuntime, AgentSink, Attachment, PermissionAnswer } from './base.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeRuntime implements AgentRuntime {
  private waiting = new Map<string, (a: PermissionAnswer) => void>();
  private stop = false;
  private busy = false;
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
    if (this.busy) return;
    this.busy = true; this.stop = false;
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
  }

  async interrupt() {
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
  close() { this.interrupt(); }
}

export class FakeDriver implements AgentDriver {
  constructor(public kind: AgentKind, private real: AgentDriver) {}
  async info(): Promise<AgentInfo> {
    const r = await this.real.info().catch(() => null);
    return {
      agent: this.kind, available: true, version: 'fake',
      models: r?.models?.length ? r.models : [{ id: '', label: 'Default', isDefault: true }],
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
  shutdown() { this.real.shutdown(); }
}
