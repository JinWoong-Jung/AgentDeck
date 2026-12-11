// Plan usage at the bottom of the sidebar: how much of each Claude / Codex rate-limit window is used
// (or left) and when it resets.
import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { ChevronDown, RefreshCw } from 'lucide-react';
import type { AgentUsage, UsageWindow } from '../../../shared/types';
import { refreshUsage, useStore } from '../store';
import { AgentMark } from './ui';

const PLAN: Record<string, string> = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', plus: 'Plus', free: 'Free', business: 'Business', edu: 'Edu' };

export function untilText(at: number | null, now: number): string {
  if (!at) return '';
  const m = Math.max(0, Math.round((at - now) / 60000));
  if (m < 1) return '곧 초기화';
  if (m < 60) return `${m}분 후`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}시간 ${m % 60}분 후`;
  return `${Math.floor(h / 24)}일 ${h % 24}시간 후`;
}

function absText(at: number | null) {
  if (!at) return '';
  return new Date(at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

function Bar({ w, now, left }: { w: UsageWindow; now: number; left: boolean }) {
  const used = Math.max(0, Math.min(100, w.usedPercent ?? 0));
  const tone = used >= 90 ? 'bg-err' : used >= 70 ? 'bg-warn' : 'bg-ink/70';
  const shown = left ? 100 - used : used;
  return (
    <div className="grid grid-cols-[52px_1fr_auto] items-center gap-x-2 gap-y-0.5"
      title={`${w.label}: ${Math.round(used)}% 사용 · ${Math.round(100 - used)}% 남음${w.resetsAt ? `\n${absText(w.resetsAt)} 초기화` : ''}`}>
      <span className="truncate text-[11.5px] text-muted">{w.label}</span>
      <span className="h-[5px] overflow-hidden rounded-full bg-tint">
        <span className={clsx('block h-full rounded-full transition-[width] duration-500', tone)} style={{ width: `${shown}%` }} />
      </span>
      <span className={clsx('w-[34px] text-right text-[11.5px] font-semibold tabular-nums', used >= 90 ? 'text-err' : used >= 70 ? 'text-warn' : 'text-fg')}>
        {Math.round(shown)}%
      </span>
      <span />
      <span className="col-span-2 -mt-0.5 truncate text-[10.5px] text-faint">{w.resetsAt ? `${untilText(w.resetsAt, now)} 초기화` : ''}</span>
    </div>
  );
}

function AgentBlock({ u, now, left }: { u: AgentUsage; now: number; left: boolean }) {
  const [more, setMore] = useState(false);
  const main = u.windows.slice(0, 2);
  const extra = u.windows.slice(2);
  return (
    <div>
      <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold">
        <AgentMark agent={u.agent} size={12} />
        {u.agent === 'claude' ? 'Claude' : 'Codex'}
        {u.plan && <span className="rounded-full bg-tint px-1.5 text-[10.5px] font-medium text-muted">{PLAN[u.plan] ?? u.plan}</span>}
        {extra.length > 0 && (
          <button onClick={() => setMore((m) => !m)} className="ml-auto flex items-center text-[10.5px] font-normal text-faint hover:text-fg">
            모델별 {extra.length}<ChevronDown size={12} className={clsx('transition-transform', more && 'rotate-180')} />
          </button>
        )}
      </div>
      {u.windows.length ? (
        <div className="space-y-1.5">
          {[...main, ...(more ? extra : [])].map((w) => <Bar key={w.label} w={w} now={now} left={left} />)}
        </div>
      ) : (
        <div className="text-[11px] leading-snug text-faint">{u.error ?? '정보 없음'}</div>
      )}
    </div>
  );
}

export function UsagePanel() {
  const usage = useStore((s) => s.usage);
  const [now, setNow] = useState(Date.now());
  const [left, setLeft] = useState(() => localStorage.getItem('usage:left') === '1');
  const [open, setOpen] = useState(() => localStorage.getItem('usage:open') !== '0');
  const [busy, setBusy] = useState(false);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  useEffect(() => { localStorage.setItem('usage:left', left ? '1' : '0'); }, [left]);
  useEffect(() => { localStorage.setItem('usage:open', open ? '1' : '0'); }, [open]);
  if (!usage.length) return null;

  // collapsed: one line, the fullest window of each agent
  const worst = usage.map((u) => ({ u, w: [...u.windows].sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0))[0] }));

  return (
    <div className="pb-safe border-t border-line px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1">
        <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-faint hover:text-fg">
          사용량 <ChevronDown size={12} className={clsx('transition-transform', !open && '-rotate-90')} />
        </button>
        <div className="ml-auto flex items-center gap-0.5">
          <div className="flex rounded-[7px] border border-line p-px text-[10.5px]">
            <button onClick={() => setLeft(false)} className={clsx('rounded-[5px] px-1.5', !left ? 'bg-tint font-semibold text-fg' : 'text-faint')}>사용</button>
            <button onClick={() => setLeft(true)} className={clsx('rounded-[5px] px-1.5', left ? 'bg-tint font-semibold text-fg' : 'text-faint')}>남음</button>
          </div>
          <button title="새로고침" disabled={busy}
            onClick={async () => { setBusy(true); await refreshUsage(); setBusy(false); }}
            className="grid size-6 place-items-center rounded-[6px] text-faint hover:bg-tint hover:text-fg">
            <RefreshCw size={12} className={clsx(busy && 'animate-spin')} />
          </button>
        </div>
      </div>
      {open ? (
        <div className="space-y-2.5">{usage.map((u) => <AgentBlock key={u.agent} u={u} now={now} left={left} />)}</div>
      ) : (
        <div className="flex items-center gap-3 text-[11.5px]">
          {worst.map(({ u, w }) => (
            <span key={u.agent} className="flex min-w-0 items-center gap-1" title={w ? `${w.label} ${untilText(w.resetsAt, now)} 초기화` : u.error}>
              <AgentMark agent={u.agent} size={11} />
              {w ? <><span className="font-semibold tabular-nums">{Math.round(left ? 100 - (w.usedPercent ?? 0) : w.usedPercent ?? 0)}%</span>
                <span className="truncate text-faint">{w.label}</span></> : <span className="text-faint">–</span>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
