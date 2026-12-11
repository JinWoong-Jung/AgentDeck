import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { Brain, ChevronRight, CircleCheck, CircleX, CircleSlash, Info, AlertTriangle, ListChecks, Circle, CircleDot, Network } from 'lucide-react';
import type { EventBody, SessionMeta, TimelineEvent } from '../../../shared/types';
import { goSession, type LiveEvent } from '../store';
import { Markdown } from './Markdown';
import { ToolCard, ToolGroup, type ToolBlock, type ChildBlock } from './ToolCard';
import { PermissionCard } from './PermissionCard';

type Ev<K extends EventBody['kind']> = Extract<EventBody, { kind: K }>;

type Block =
  | { type: 'user'; ev: Ev<'user_message'> & { seq?: number }; queued: boolean }
  | { type: 'text'; id: string; text: string; streaming?: boolean }
  | { type: 'reasoning'; id: string; text: string; streaming?: boolean }
  | ToolBlock
  | { type: 'plan'; ev: Ev<'plan'> }
  | { type: 'perm'; req: Ev<'permission_request'>; resolved?: string }
  | { type: 'turn_end'; ev: Ev<'turn_end'> }
  | { type: 'info'; ev: Ev<'info'> };

function build(events: TimelineEvent[], live: Record<string, LiveEvent>): Block[] {
  const ends = new Map<string, Ev<'tool_end'>>();
  const resolved = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'tool_end') ends.set(e.itemId, e);
    else if (e.kind === 'permission_resolved') resolved.set(e.reqId, e.decision);
  }
  const blocks: Block[] = [];
  const tools = new Map<string, ToolBlock>();
  const finals = new Set<string>();
  let plan: { type: 'plan'; ev: Ev<'plan'> } | null = null;
  const pendingUsers: Extract<Block, { type: 'user' }>[] = [];

  for (const e of events) {
    switch (e.kind) {
      case 'user_message': {
        const b = { type: 'user' as const, ev: e, queued: !!e.queued };
        blocks.push(b);
        if (e.queued) pendingUsers.push(b);
        plan = null;
        break;
      }
      case 'turn_start':
        // a queued message has been picked up once the next turn starts
        pendingUsers.splice(0).forEach((u) => (u.queued = false));
        break;
      case 'assistant_message': {
        finals.add(e.itemId);
        const b: ChildBlock = { type: 'text', id: e.itemId, text: e.text };
        const parent = e.parent ? tools.get(e.parent) : undefined;
        if (parent) parent.children.push(b); else blocks.push(b);
        break;
      }
      case 'reasoning':
        finals.add(e.itemId);
        blocks.push({ type: 'reasoning', id: e.itemId, text: e.text });
        break;
      case 'tool_start': {
        const b: ToolBlock = { type: 'tool', start: e, end: ends.get(e.itemId), children: [] };
        tools.set(e.itemId, b);
        const parent = e.parent ? tools.get(e.parent) : undefined;
        if (parent) parent.children.push(b); else blocks.push(b);
        break;
      }
      case 'plan':
        if (plan) plan.ev = e; else { plan = { type: 'plan', ev: e }; blocks.push(plan); }
        break;
      case 'permission_request':
        blocks.push({ type: 'perm', req: e, resolved: resolved.get(e.reqId) });
        break;
      case 'turn_end':
        pendingUsers.splice(0).forEach((u) => (u.queued = false));
        blocks.push({ type: 'turn_end', ev: e });
        plan = null;
        break;
      case 'info':
        blocks.push({ type: 'info', ev: e });
        break;
    }
  }
  for (const l of Object.values(live)) {
    if (l.kind === 'tool_output_delta') {
      const t = tools.get(l.itemId);
      if (t) t.liveOut = l.text;
    } else if (l.kind === 'reasoning_delta' && !finals.has(l.itemId)) {
      blocks.push({ type: 'reasoning', id: l.itemId, text: l.text, streaming: true });
    }
  }
  for (const l of Object.values(live)) {
    if (l.kind === 'assistant_delta' && !finals.has(l.itemId)) {
      const parent = l.parent ? tools.get(l.parent) : undefined;
      if (parent) parent.children.push({ type: 'text', id: l.itemId, text: l.text });
      else blocks.push({ type: 'text', id: l.itemId, text: l.text, streaming: true });
    }
  }
  return blocks;
}

/** Fold runs of 3+ finished tool calls. */
function group(blocks: Block[]): (Block | { type: 'group'; items: ToolBlock[] })[] {
  const out: (Block | { type: 'group'; items: ToolBlock[] })[] = [];
  let run: ToolBlock[] = [];
  const flush = () => {
    if (run.length >= 3 && run.every((r) => r.end) && !run.some((r) => r.start.tool === 'edit')) out.push({ type: 'group', items: run });
    else out.push(...run);
    run = [];
  };
  for (const b of blocks) {
    if (b.type === 'tool') run.push(b);
    else { flush(); out.push(b); }
  }
  flush();
  return out;
}

function Reasoning({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);
  const last = text.trim().split('\n').filter(Boolean).pop() ?? '';
  return (
    <div className="text-[13.5px]">
      <button onClick={() => setOpen((o) => !o)} className="flex max-w-full items-center gap-1.5 text-faint hover:text-muted">
        <Brain size={14} className="shrink-0" />
        <span className={clsx('shrink-0', streaming && 'shimmer-text')}>{streaming ? '생각 중' : '생각'}</span>
        {!open && streaming && <span className="truncate italic opacity-80">{last.slice(0, 120)}</span>}
        <ChevronRight size={13} className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
      </button>
      {open && <div className="mt-1.5 border-l-2 border-line pl-3 text-muted"><Markdown text={text} streaming={streaming} /></div>}
    </div>
  );
}

function PlanCard({ ev }: { ev: Ev<'plan'> }) {
  const done = ev.steps.filter((s) => s.status === 'completed').length;
  return (
    <div className="rounded-ctl border border-line bg-surface px-3.5 py-2.5">
      <div className="mb-1.5 flex items-center gap-2 text-[13px] font-medium">
        <ListChecks size={15} className="text-muted" /> 할 일 <span className="text-faint">{done}/{ev.steps.length}</span>
      </div>
      {ev.explanation && <div className="mb-1.5 text-[13px] text-muted">{ev.explanation}</div>}
      <ul className="space-y-1">
        {ev.steps.map((s, i) => (
          <li key={i} className="flex items-start gap-2 text-[13.5px]">
            {s.status === 'completed' ? <CircleCheck size={15} className="mt-0.5 shrink-0 text-ok" />
              : s.status === 'inProgress' ? <CircleDot size={15} className="mt-0.5 shrink-0 text-codex" />
              : <Circle size={15} className="mt-0.5 shrink-0 text-faint" />}
            <span className={clsx(s.status === 'completed' && 'text-faint line-through', s.status === 'inProgress' && 'font-medium')}>{s.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function fmtDur(ms?: number) {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
}
function fmtTok(n?: number) {
  if (!n) return '';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function TurnEnd({ ev }: { ev: Ev<'turn_end'> }) {
  if (ev.status === 'failed') {
    return (
      <div className="flex items-start gap-2 rounded-ctl border border-err/40 bg-err-soft px-3 py-2 text-[13px] text-err">
        <CircleX size={15} className="mt-0.5 shrink-0" />
        <span className="whitespace-pre-wrap break-words">{ev.error || '작업이 실패했습니다'}</span>
      </div>
    );
  }
  const bits = [fmtDur(ev.durationMs), ev.outputTokens ? `출력 ${fmtTok(ev.outputTokens)} 토큰` : '', ev.costUsd ? `$${ev.costUsd.toFixed(3)}` : ''].filter(Boolean);
  return (
    <div className="flex items-center gap-2 py-0.5 text-[12px] text-faint">
      {ev.status === 'interrupted' ? <CircleSlash size={13} /> : <CircleCheck size={13} />}
      <span>{ev.status === 'interrupted' ? '중단됨' : '완료'}</span>
      {bits.length > 0 && <span>· {bits.join(' · ')}</span>}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

function Working({ since }: { since?: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  const secs = since ? Math.max(0, Math.round((Date.now() - since) / 1000)) : 0;
  return (
    <div className="flex items-center gap-2 py-1 text-[13.5px]">
      <span className="size-2 rounded-full bg-ok pulse-dot" />
      <span className="shimmer-text font-medium">작업 중</span>
      {since && <span className="text-[12px] text-faint">{secs < 60 ? `${secs}초` : `${Math.floor(secs / 60)}분 ${secs % 60}초`}</span>}
    </div>
  );
}

export function Timeline({ session, events, live }: { session: SessionMeta; events: TimelineEvent[]; live: Record<string, LiveEvent> }) {
  const blocks = useMemo(() => group(build(events, live)), [events, live]);
  const lastTurnStart = useMemo(() => [...events].reverse().find((e) => e.kind === 'turn_start' || e.kind === 'turn_end'), [events]);
  const running = session.state === 'running' || session.state === 'starting';
  const streamingTail = blocks.length > 0 && (blocks[blocks.length - 1] as any).streaming;
  const waiting = session.pending > 0;

  return (
    <div className="space-y-3.5">
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'user':
            return (
              <div key={'u' + (b.ev.seq ?? i)} className="flex justify-end pt-2">
                <div className="max-w-[88%] space-y-2">
                  {b.ev.images?.length ? (
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {b.ev.images.map((im) => (
                        <a key={im} href={`/api/uploads/${im}`} target="_blank" rel="noreferrer">
                          <img src={`/api/uploads/${im}`} className="h-24 rounded-ctl border border-line object-cover" />
                        </a>
                      ))}
                    </div>
                  ) : null}
                  {b.ev.text && b.ev.from ? <TeamMessage from={b.ev.from} text={b.ev.text} /> : b.ev.text && (
                    <div className="whitespace-pre-wrap break-words rounded-[16px] rounded-br-[6px] bg-tint px-3.5 py-2.5 text-[14.5px]">{b.ev.text}</div>
                  )}
                  {b.queued && <div className="text-right text-[11.5px] text-faint">대기 중 · 현재 작업이 끝나면 전달됩니다</div>}
                </div>
              </div>
            );
          case 'text':
            return <div key={'t' + b.id} className="text-[15px]"><Markdown text={b.text} streaming={b.streaming} /></div>;
          case 'reasoning':
            return <Reasoning key={'r' + b.id} text={b.text} streaming={b.streaming} />;
          case 'tool':
            return <ToolCard key={b.start.itemId} b={b} />;
          case 'group':
            return <ToolGroup key={'g' + b.items[0].start.itemId} blocks={b.items} />;
          case 'plan':
            return <PlanCard key={'p' + i} ev={b.ev} />;
          case 'perm':
            return <PermissionCard key={b.req.reqId} req={b.req} resolved={b.resolved} session={session} />;
          case 'turn_end':
            return <TurnEnd key={'e' + i} ev={b.ev} />;
          case 'info':
            return (
              <div key={'i' + i} className={clsx('flex items-start gap-2 text-[12.5px]',
                b.ev.level === 'error' ? 'text-err' : b.ev.level === 'warn' ? 'text-warn' : 'text-faint')}>
                {b.ev.level === 'error' || b.ev.level === 'warn' ? <AlertTriangle size={13} className="mt-0.5 shrink-0" /> : <Info size={13} className="mt-0.5 shrink-0" />}
                <span className="whitespace-pre-wrap break-words">{b.ev.text}</span>
              </div>
            );
        }
      })}
      {running && !waiting && !streamingTail && <Working since={lastTurnStart?.kind === 'turn_start' ? lastTurnStart.ts : undefined} />}
    </div>
  );
}

/** a message another agent of the team sent (a hand-off from the lead, or a report back) */
function TeamMessage({ from, text }: { from: { id: string; name: string }; text: string }) {
  const [open, setOpen] = useState(false);
  // "[name 보고 · 완료]" headers become a tag next to the sender
  const m = text.match(/^\[[^\]\n]*?(보고|결과)(?: · ([^\]\n]+))?\]\s*/);
  const tag = m ? (m[2] ? `${m[1]} · ${m[2]}` : m[1]) : '';
  if (m) text = text.slice(m[0].length);
  const long = text.length > 700;
  return (
    <div className="rounded-[16px] rounded-br-[6px] border border-line bg-surface px-3.5 py-2.5 shadow-soft">
      <button onClick={() => goSession(from.id)} className="mb-1 flex items-center gap-1.5 text-[11.5px] font-semibold text-muted hover:text-fg">
        <Network size={12} /> {from.name}
        {tag && <span className="rounded-full bg-tint px-1.5 py-px font-medium text-faint">{tag}</span>}
      </button>
      <div className={clsx('relative text-[14px]', long && !open && 'max-h-[220px] overflow-hidden')}>
        <Markdown text={text} />
        {long && !open && <div className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-surface" />}
      </div>
      {long && <button onClick={() => setOpen((o) => !o)} className="mt-1 text-[12px] text-faint hover:text-fg">{open ? '접기' : '전체 보기'}</button>}
    </div>
  );
}
