// Settings → 사용 내역: which sessions used the plan, from the transcripts on the server (no model calls).
import { useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import clsx from 'clsx';
import type { UsageReport, UsageRequest, UsageSession, UsageTokens } from '../../../shared/types';
import { api, openSession } from '../store';
import { AgentMark, shortPath } from './ui';

const RANGES = [[1, '1시간'], [5, '5시간'], [24, '24시간']] as const;

function k(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}
const time = (t: number) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
const tokens = (t: UsageTokens) => `캐시 쓰기 ${k(t.cacheWrite)} · 캐시 읽기 ${k(t.cacheRead)} · 새 입력 ${k(t.input)} · 출력 ${k(t.output)}`;

const TRIGGER: Record<UsageRequest['trigger'], string> = { user: '직접', team: '팀 메시지', subagent: '서브에이전트' };

export function UsageTab() {
  const [hours, setHours] = useState<number>(5);
  const [r, setR] = useState<UsageReport | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => {
    setBusy(true); setErr('');
    api<UsageReport>(`/api/usage-report?hours=${hours}`).then(setR).catch((e) => setErr(e.message)).finally(() => setBusy(false));
  };
  useEffect(load, [hours]); // eslint-disable-line react-hooks/exhaustive-deps

  const all = r ? r.totals.claude.weight + r.totals.codex.weight : 0;
  return (
    <>
      <div className="mb-3 flex items-center gap-2">
        <div className="inline-flex rounded-[10px] border border-line p-0.5">
          {RANGES.map(([h, label]) => (
            <button key={h} onClick={() => setHours(h)}
              className={clsx('rounded-[8px] px-3 py-1.5 text-[13px] font-medium', hours === h ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>최근 {label}</button>
          ))}
        </div>
        <button title="다시 읽기" onClick={load} disabled={busy} className="ml-auto grid size-8 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-fg disabled:opacity-40">
          <RefreshCw size={14} className={clsx(busy && 'animate-spin')} />
        </button>
      </div>
      <p className="mb-4 text-[12px] leading-relaxed text-faint">
        서버에 남은 Claude·Codex 대화 기록에서 모델 요청을 모두 더했습니다. 모델을 부르지 않으니 이 화면은 사용량을 쓰지 않습니다.
        ‘몫’은 토큰 종류별 가격 비율(캐시 읽기 0.1, 새 입력 1, 캐시 쓰기 1.25~2, 출력 5)로 환산한 비교용 값입니다.
      </p>
      {err ? <div className="text-[13px] text-err">{err}</div> : !r ? (
        <div className="flex items-center gap-2 text-[13px] text-faint"><Loader2 size={14} className="animate-spin" />기록을 읽는 중…</div>
      ) : !r.sessions.length ? (
        <div className="rounded-ctl border border-dashed border-line p-6 text-center text-[13px] text-faint">이 시간 동안 모델 요청이 없습니다</div>
      ) : (
        <>
          <section className="mb-6">
            <h3 className="mb-2 text-[13px] font-semibold text-muted">세션별</h3>
            <div className="divide-y divide-line rounded-ctl border border-line">
              {r.sessions.map((s) => <SessionRow key={`${s.agent}:${s.id}`} s={s} share={all ? s.weight / all : 0} />)}
            </div>
          </section>
          <section>
            <h3 className="mb-1 text-[13px] font-semibold text-muted">가장 무거웠던 요청</h3>
            <p className="mb-2 text-[12px] leading-relaxed text-faint">
              캐시 쓰기가 큰 요청은 대화 전체를 처음부터 다시 읽은 것입니다. 한동안 쉬었던 긴 대화를 다시 깨우면(직접이든 팀 메시지든) 이렇게 됩니다.
            </p>
            <div className="divide-y divide-line rounded-ctl border border-line">
              {r.top.map((q, i) => (
                <div key={i} className="flex items-center gap-3 px-3.5 py-2">
                  <span className="w-11 shrink-0 font-mono text-[11.5px] text-faint">{time(q.at)}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[12.5px]">
                      <AgentMark agent={q.agent} size={12} />
                      <span className="truncate font-medium">{q.title}</span>
                      <span className={clsx('shrink-0 rounded-full px-1.5 py-px text-[10.5px]', q.trigger === 'user' ? 'bg-tint text-muted' : 'bg-warn-soft text-warn')}>{TRIGGER[q.trigger]}</span>
                    </div>
                    <div className="truncate text-[11.5px] text-faint">{tokens(q.tokens)}</div>
                  </div>
                  <span className="shrink-0 text-[12px] tabular-nums text-muted">{all ? `${((q.weight / all) * 100).toFixed(1)}%` : ''}</span>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </>
  );
}

function SessionRow({ s, share }: { s: UsageSession; share: number }) {
  return (
    <div className="px-3.5 py-2.5">
      <div className="flex items-center gap-2">
        <AgentMark agent={s.agent} size={13} />
        {s.deckId
          ? <button onClick={() => openSession(s.deckId!)} className="min-w-0 truncate text-left text-[13.5px] font-medium hover:underline">{s.title}</button>
          : <span className="min-w-0 truncate text-[13.5px] font-medium">{s.title}</span>}
        {!s.deckId && <span className="shrink-0 rounded-full bg-tint px-1.5 py-px text-[10.5px] text-muted">AgentDeck 밖</span>}
        <span className="ml-auto shrink-0 text-[13px] font-semibold tabular-nums">{(share * 100).toFixed(1)}%</span>
      </div>
      <div className="my-1.5 h-1.5 overflow-hidden rounded-full bg-tint">
        <div className={clsx('h-full rounded-full', s.agent === 'claude' ? 'bg-[#D97757]' : 'bg-[#6E7BF2]')} style={{ width: `${Math.max(share * 100, 0.5)}%` }} />
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-faint">
        <span>요청 {s.requests}회</span>
        <span>턴: 직접 {s.turns.user} · <span className={clsx(s.turns.team > 0 && 'text-warn')}>팀 메시지 {s.turns.team}</span></span>
        {s.rebuilds > 0 && <span className="text-warn">처음부터 다시 읽기 {s.rebuilds}회</span>}
        <span>최대 문맥 {k(s.peakContext)}</span>
        {s.cwd && <span className="truncate">{shortPath(s.cwd)}</span>}
      </div>
      <div className="mt-0.5 text-[11.5px] text-faint">{tokens(s.tokens)}</div>
    </div>
  );
}
