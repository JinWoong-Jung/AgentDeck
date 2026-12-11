// Team view: the lead session in the middle, its sub-agents around it, and the
// hand-offs between them drawn as live edges. Nodes can be dragged; the canvas pans and zooms.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import clsx from 'clsx';
import {
  Plus, Link2, Maximize2, Minus, Square, Send, MoreHorizontal, ExternalLink, Pencil, Unlink, CornerDownLeft, Crown, AlertTriangle, Loader2,
} from 'lucide-react';
import type { AgentKind, SessionMeta, TimelineEvent } from '../../../shared/types';
import { useStore, actions, api, toast, watchSessions, goSession, type LiveEvent } from '../store';
import { AgentMark, Button, Modal, StatusDot, stateText, useDismiss, agentLabel, shortPath } from './ui';

type Pt = { x: number; y: number };
const LEAD_W = 300;
const NODE_W = 268;

function defaultPos(i: number, n: number): Pt {
  const a = -Math.PI / 2 + Math.PI / n + (2 * Math.PI * i) / n;
  return { x: Math.round(Math.cos(a) * 480), y: Math.round(Math.sin(a) * 340) };
}

function loadLayout(leadId: string): Record<string, Pt> {
  try { return JSON.parse(localStorage.getItem(`team:${leadId}`) ?? '{}'); } catch { return {}; }
}

/** control point of the edge lead -> member, bent a little so lines do not look rigid */
function ctrl(a: Pt, b: Pt): Pt {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const dx = b.x - a.x, dy = b.y - a.y;
  return { x: mx - dy * 0.12, y: my + dx * 0.12 };
}
const qpath = (a: Pt, c: Pt, b: Pt) => `M${a.x},${a.y} Q${c.x},${c.y} ${b.x},${b.y}`;

function plain(md: string) {
  return md.replace(/```[\s\S]*?```/g, ' ').replace(/^\s*([-*+]|\d+\.)\s+/gm, '').replace(/[#*_`>|]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** one line describing what a member is doing right now */
function activity(s: SessionMeta, events: TimelineEvent[] = [], live: Record<string, LiveEvent> = {}): { tone: 'warn' | 'live' | 'done' | 'none'; text: string } {
  if (s.pending > 0) return { tone: 'warn', text: `승인 대기 ${s.pending}건 · 열어서 확인하세요` };
  if (s.state === 'running' || s.state === 'starting') {
    const streaming = Object.values(live).filter((l) => l.kind === 'assistant_delta').pop() as any;
    if (streaming?.text) return { tone: 'live', text: plain(streaming.text).slice(-110) };
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === 'turn_start' || e.kind === 'user_message') break;
      if (e.kind === 'tool_start') return { tone: 'live', text: `${e.name} ${e.title ?? ''}`.trim() };
    }
    return { tone: 'live', text: '생각 중…' };
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'assistant_message' && !e.parent) return { tone: 'done', text: plain(e.text).slice(0, 160) };
    if (e.kind === 'user_message') break;
  }
  return { tone: 'none', text: s.task ? '' : '아직 맡은 작업이 없습니다' };
}

export function TeamView({ lead, current }: { lead: SessionMeta; current: string }) {
  const sessions = useStore((s) => s.sessions);
  const data = useStore((s) => s.data);
  const members = useMemo(
    () => Object.values(sessions).filter((s) => s.parentId === lead.id && !s.archived).sort((a, b) => a.createdAt - b.createdAt),
    [sessions, lead.id]);
  const ids = useMemo(() => [lead.id, ...members.map((m) => m.id)], [lead.id, members]);
  useEffect(() => watchSessions(ids), [ids.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const [layout, setLayout] = useState<Record<string, Pt>>(() => loadLayout(lead.id));
  const pos = (id: string, i: number): Pt => (id === lead.id ? layout[id] ?? { x: 0, y: 0 } : layout[id] ?? defaultPos(i, members.length));
  const saveLayout = (next: Record<string, Pt>) => { setLayout(next); localStorage.setItem(`team:${lead.id}`, JSON.stringify(next)); };

  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const fitted = useRef(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = () => {
    if (!size.w) return;
    const pts = ids.map((id, i) => pos(id, i - 1));
    const minX = Math.min(...pts.map((p) => p.x)) - LEAD_W / 2 - 30, maxX = Math.max(...pts.map((p) => p.x)) + LEAD_W / 2 + 30;
    const minY = Math.min(...pts.map((p) => p.y)) - 140, maxY = Math.max(...pts.map((p) => p.y)) + 140;
    const top = 60; // room for the toolbar
    const k = Math.max(0.4, Math.min(1, size.w / (maxX - minX), (size.h - top) / (maxY - minY)));
    setView({ k, x: size.w / 2 - ((minX + maxX) / 2) * k, y: top + (size.h - top) / 2 - ((minY + maxY) / 2) * k });
  };
  useEffect(() => { if (size.w && !fitted.current) { fitted.current = true; fit(); } }, [size.w]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (fitted.current) fit(); }, [members.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- pan / drag ----
  const drag = useRef<{ kind: 'pan' | 'node'; id?: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const onDown = (e: RPointerEvent, id?: string) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button,textarea,input,a')) return;
    const p = id ? pos(id, members.findIndex((m) => m.id === id)) : { x: view.x, y: view.y };
    drag.current = { kind: id ? 'node' : 'pan', id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    e.stopPropagation();
  };
  const onMove = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    if (d.kind === 'pan') setView((v) => ({ ...v, x: d.ox + dx, y: d.oy + dy }));
    else setLayout((l) => ({ ...l, [d.id!]: { x: Math.round(d.ox + dx / view.k), y: Math.round(d.oy + dy / view.k) } }));
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.kind === 'node' && d.moved) saveLayout(layout);
  };
  const zoom = (f: number, cx = size.w / 2, cy = size.h / 2) => setView((v) => {
    const k = Math.max(0.35, Math.min(1.6, v.k * f));
    return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
  });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    };
    el.addEventListener('wheel', w, { passive: false });
    return () => el.removeEventListener('wheel', w);
  });

  // ---- hand-offs drawn as dots travelling along the edges ----
  const [now, setNow] = useState(Date.now());
  const pulses = useMemo(() => {
    const out: { key: string; from: string; to: string }[] = [];
    for (const id of ids) {
      for (const e of data[id]?.events ?? []) {
        if (e.kind === 'user_message' && e.from && now - e.ts < 6000 && ids.includes(e.from.id)) out.push({ key: `${id}:${e.seq}`, from: e.from.id, to: id });
      }
    }
    return out;
  }, [data, ids, now]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const [modal, setModal] = useState<null | { mode: 'new' | 'link' } | { mode: 'edit'; s: SessionMeta }>(null);
  const compact = size.w > 0 && size.w < 640;
  const leadPos = pos(lead.id, -1);

  const toolbar = (
    <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
      <Button size="sm" variant="ink" onClick={() => setModal({ mode: 'new' })}><Plus size={15} /> 서브에이전트 추가</Button>
      <Button size="sm" variant="outline" onClick={() => setModal({ mode: 'link' })}><Link2 size={14} /> 기존 세션 연결</Button>
    </div>
  );

  return (
    <div className="relative h-full min-h-0">
      {compact ? (
        <div ref={box} className="h-full overflow-y-auto px-4 py-4">
          <div className="mb-3">{toolbar}</div>
          <Node s={lead} lead current={current === lead.id} data={data[lead.id]} onEdit={() => setModal({ mode: 'edit', s: lead })} leadId={lead.id} />
          <div className="ml-6 border-l-2 border-dashed border-line-strong pl-4 pt-3">
            {members.map((m) => (
              <div key={m.id} className="relative mb-3">
                <span className={clsx('absolute -left-[18px] top-6 h-0.5 w-4', m.state === 'running' ? 'bg-ok' : 'bg-line-strong')} />
                <Node s={m} current={current === m.id} data={data[m.id]} onEdit={() => setModal({ mode: 'edit', s: m })} leadId={lead.id} />
              </div>
            ))}
            {!members.length && <EmptyTeam />}
          </div>
        </div>
      ) : (
        <div ref={box} className="team-grid relative h-full touch-none select-none overflow-hidden"
          onPointerDown={(e) => onDown(e)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-2 p-3">
            {toolbar}
            <div className="pointer-events-auto flex items-center gap-1 rounded-ctl border border-line bg-surface p-0.5 shadow-soft">
              <IconBtn title="축소" onClick={() => zoom(1 / 1.2)}><Minus size={15} /></IconBtn>
              <span className="w-10 text-center text-[11.5px] tabular-nums text-faint">{Math.round(view.k * 100)}%</span>
              <IconBtn title="확대" onClick={() => zoom(1.2)}><Plus size={15} /></IconBtn>
              <IconBtn title="화면에 맞추기" onClick={fit}><Maximize2 size={14} /></IconBtn>
              <IconBtn title="배치 초기화" onClick={() => { saveLayout({}); setTimeout(fit, 0); }}><CornerDownLeft size={14} /></IconBtn>
            </div>
          </div>
          {!members.length && (
            <div className="pointer-events-none absolute inset-x-0 bottom-6 z-10 flex justify-center"><EmptyTeam /></div>
          )}
          <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
            <svg className="absolute left-0 top-0 overflow-visible" width="1" height="1">
              {members.map((m, i) => {
                const p = pos(m.id, i);
                const c = ctrl(leadPos, p);
                const busy = m.state === 'running' || m.state === 'starting';
                const warn = m.pending > 0 || m.state === 'waiting';
                const color = warn ? 'var(--warn)' : m.state === 'error' ? 'var(--err)' : busy ? `var(--${m.agent})` : 'var(--border-strong)';
                return (
                  <g key={m.id}>
                    {busy && <path d={qpath(leadPos, c, p)} fill="none" stroke={color} strokeOpacity=".18" strokeWidth="10" strokeLinecap="round" />}
                    <path d={qpath(leadPos, c, p)} fill="none" stroke={color} strokeWidth={busy || warn ? 2.2 : 1.6}
                      className={clsx(busy && 'edge-flow', warn && 'edge-wait')} strokeLinecap="round" />
                  </g>
                );
              })}
              {pulses.map((pl) => {
                const leadToMember = pl.from === lead.id;
                const mid = leadToMember ? pl.to : pl.from;
                const i = members.findIndex((m) => m.id === mid);
                if (i < 0) return null;
                const p = pos(mid, i);
                const c = ctrl(leadPos, p);
                const d = leadToMember ? qpath(leadPos, c, p) : qpath(p, c, leadPos);
                const color = `var(--${(leadToMember ? lead : members[i]).agent})`;
                return (
                  <g key={pl.key} className="pulse-travel">
                    <circle r="9" fill={color} opacity=".25"><animateMotion dur="1.2s" fill="freeze" path={d} /></circle>
                    <circle r="4.5" fill={color}><animateMotion dur="1.2s" fill="freeze" path={d} /></circle>
                  </g>
                );
              })}
            </svg>
            {members.map((m, i) => {
              const p = pos(m.id, i);
              const c = ctrl(leadPos, p);
              const mid = { x: 0.25 * leadPos.x + 0.5 * c.x + 0.25 * p.x, y: 0.25 * leadPos.y + 0.5 * c.y + 0.25 * p.y };
              return m.role ? (
                <div key={'l' + m.id} className="absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border border-line bg-bg px-2.5 py-0.5 text-[11.5px] font-medium text-muted shadow-soft"
                  style={{ left: mid.x, top: mid.y }}>{m.role}</div>
              ) : null;
            })}
            <div className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: leadPos.x, top: leadPos.y, width: LEAD_W }}>
              <Node s={lead} lead current={current === lead.id} data={data[lead.id]} onDragStart={(e) => onDown(e, lead.id)}
                onEdit={() => setModal({ mode: 'edit', s: lead })} leadId={lead.id} />
            </div>
            {members.map((m, i) => {
              const p = pos(m.id, i);
              return (
                <div key={m.id} className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: p.x, top: p.y, width: NODE_W }}>
                  <Node s={m} current={current === m.id} data={data[m.id]} onDragStart={(e) => onDown(e, m.id)}
                    onEdit={() => setModal({ mode: 'edit', s: m })} leadId={lead.id} />
                </div>
              );
            })}
          </div>
        </div>
      )}
      {modal && <MemberModal lead={lead} state={modal} onClose={() => setModal(null)} />}
    </div>
  );
}

function EmptyTeam() {
  return (
    <div className="max-w-[360px] rounded-card border border-dashed border-line-strong bg-surface/80 px-4 py-3 text-center text-[13px] text-muted backdrop-blur">
      서브에이전트를 추가하면 리더가 일을 나눠 맡기고, 결과가 이 화면에서 오가는 게 보입니다.
    </div>
  );
}

function IconBtn({ children, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...p} className="grid size-7 place-items-center rounded-[7px] text-muted hover:bg-tint hover:text-fg">{children}</button>;
}

function Node({ s, lead, current, data, onDragStart, onEdit, leadId }: {
  s: SessionMeta; lead?: boolean; current: boolean; leadId: string;
  data?: { events: TimelineEvent[]; live: Record<string, LiveEvent>; loaded: boolean };
  onDragStart?: (e: RPointerEvent) => void; onEdit: () => void;
}) {
  const [composing, setComposing] = useState(false);
  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const menuRef = useDismiss(menu, () => setMenu(false));
  const act = activity(s, data?.events, data?.live);
  const busy = s.state === 'running' || s.state === 'starting';
  const warn = s.pending > 0 || s.state === 'waiting';

  const send = () => {
    if (!text.trim()) return;
    actions.send(s.id, text.trim());
    setText(''); setComposing(false);
  };

  return (
    <div onPointerDown={(e) => e.stopPropagation()}
      className={clsx('rise rounded-card border bg-surface shadow-card transition-shadow',
        warn ? 'border-warn/60' : busy ? (s.agent === 'claude' ? 'border-claude/50' : 'border-codex/50') : 'border-line',
        current && 'ring-2 ring-ink/15', busy && 'node-glow')}
      style={busy ? { ['--glow' as any]: `var(--${s.agent})` } : undefined}>
      <div onPointerDown={onDragStart} className={clsx('flex items-center gap-2 px-3.5 pt-3', onDragStart && 'cursor-grab active:cursor-grabbing')}>
        <span className={clsx('grid size-7 shrink-0 place-items-center rounded-[9px]', s.agent === 'claude' ? 'bg-claude-soft' : 'bg-codex-soft')}>
          <AgentMark agent={s.agent} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <button onClick={() => goSession(s.id)} className={clsx('truncate text-left font-semibold hover:underline', lead ? 'text-[15px]' : 'text-[14px]')}>{s.title}</button>
            {lead && <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-ink px-1.5 py-px text-[10.5px] font-semibold text-ink-fg"><Crown size={10} />리더</span>}
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px] text-faint">
            <StatusDot s={s} className="size-1.5" />
            <span className={clsx(warn ? 'text-warn' : busy && 'text-ok')}>{stateText(s)}</span>
            <span>·</span><span className="truncate">{agentLabel(s.agent)}{s.model ? ` · ${s.model}` : ''}</span>
          </div>
        </div>
        <div ref={menuRef} className="relative">
          <button onClick={() => setMenu((m) => !m)} className="grid size-7 place-items-center rounded-[7px] text-faint hover:bg-tint hover:text-fg"><MoreHorizontal size={16} /></button>
          {menu && (
            <div className="rise absolute right-0 top-full z-50 mt-1 w-[210px] rounded-card border border-line bg-surface p-1 shadow-card">
              <Item icon={<ExternalLink size={14} />} onClick={() => goSession(s.id)}>대화 열기</Item>
              <Item icon={<Pencil size={14} />} onClick={() => { setMenu(false); onEdit(); }}>{lead ? '역할 설명 수정' : '역할 · 작업 수정'}</Item>
              {!lead && (
                <Item icon={<CornerDownLeft size={14} />} onClick={() => { setMenu(false); actions.forward(s.id, leadId).then(() => toast('리더에게 결과를 전달했습니다')).catch((e) => toast(e.message, 'error')); }}>
                  최근 결과를 리더에게 전달
                </Item>
              )}
              {!lead && (
                <Item icon={<Unlink size={14} />} danger onClick={() => { setMenu(false); actions.setTeam(s.id, { parentId: null }).catch((e) => toast(e.message, 'error')); }}>팀에서 빼기</Item>
              )}
            </div>
          )}
        </div>
      </div>

      {(s.role || s.task) && (
        <div className="px-3.5 pt-2.5">
          {s.role && !lead && <div className="text-[12px] font-semibold text-muted">{s.role}</div>}
          {s.task && <div className="line-clamp-2 text-[12.5px] leading-snug text-muted" title={s.task}>{s.task}</div>}
        </div>
      )}

      {act.text && (
        <div className={clsx('mx-3.5 mt-2.5 flex items-start gap-1.5 rounded-[9px] px-2.5 py-2 text-[12px] leading-snug',
          act.tone === 'warn' ? 'bg-warn-soft text-warn' : act.tone === 'live' ? 'bg-tint text-fg' : 'bg-tint text-muted')}>
          {act.tone === 'warn' ? <AlertTriangle size={13} className="mt-px shrink-0" /> : act.tone === 'live' ? <Loader2 size={13} className="mt-px shrink-0 animate-spin" /> : null}
          <span className={clsx(act.tone === 'live' ? 'line-clamp-1 font-mono text-[11.5px]' : 'line-clamp-3')}>{act.text}</span>
        </div>
      )}

      {composing ? (
        <div className="m-3 mt-2.5 rounded-[10px] border border-line-strong bg-bg p-1.5">
          <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} rows={2}
            placeholder={`${s.title}에게 보낼 지시`}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
              if (e.key === 'Escape') setComposing(false);
            }}
            className="block w-full resize-none bg-transparent px-1.5 py-1 text-[13px] outline-none placeholder:text-faint" />
          <div className="flex justify-end gap-1">
            <Button size="sm" variant="ghost" onClick={() => setComposing(false)}>취소</Button>
            <Button size="sm" variant="ink" disabled={!text.trim()} onClick={send}><Send size={13} />보내기</Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1 px-2.5 pb-2.5 pt-2">
          <Button size="sm" variant="ghost" onClick={() => setComposing(true)}><Send size={13} />지시</Button>
          <Button size="sm" variant="ghost" onClick={() => goSession(s.id)}><ExternalLink size={13} />열기</Button>
          {(busy || warn) && <Button size="sm" variant="ghost" onClick={() => actions.interrupt(s.id)} className="ml-auto text-err"><Square size={11} fill="currentColor" />중단</Button>}
        </div>
      )}
    </div>
  );
}

function Item({ icon, children, onClick, danger }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button onClick={onClick} className={clsx('flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] hover:bg-tint', danger && 'text-err')}>
      <span className="shrink-0 opacity-80">{icon}</span>{children}
    </button>
  );
}

// ---------------- add / link / edit ----------------

function MemberModal({ lead, state, onClose }: { lead: SessionMeta; state: { mode: 'new' | 'link' } | { mode: 'edit'; s: SessionMeta }; onClose: () => void }) {
  const agents = useStore((s) => s.agents);
  const sessions = useStore((s) => s.sessions);
  const home = useStore((s) => s.home);
  const editing = state.mode === 'edit' ? state.s : null;
  const [agent, setAgent] = useState<AgentKind>(lead.agent === 'claude' ? 'codex' : 'claude');
  const base = lead.title.split(/[-_ ]/)[0] || lead.title;
  const [name, setName] = useState('');
  const [role, setRole] = useState(editing?.role ?? '');
  const [task, setTask] = useState(editing?.task ?? '');
  const [cwd, setCwd] = useState(lead.cwd);
  const [start, setStart] = useState(true);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const candidates = useMemo(() => {
    const hasKids = new Set(Object.values(sessions).map((s) => s.parentId).filter(Boolean));
    return Object.values(sessions)
      .filter((s) => !s.archived && s.id !== lead.id && !s.parentId && !hasKids.has(s.id))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [sessions, lead.id]);

  async function submit() {
    setBusy(true);
    try {
      if (state.mode === 'new') {
        await api<SessionMeta>('/api/sessions', {
          json: { agent, cwd, title: name.trim() || `${base}-${role.trim() || 'sub'}`, parentId: lead.id, role, task, start: start && !!task.trim() },
        });
      } else if (state.mode === 'link') {
        if (!pick) return;
        await actions.setTeam(pick, { parentId: lead.id, role, task });
        if (start && task.trim()) actions.send(pick, task.trim());
      } else if (editing) {
        await actions.setTeam(editing.id, { role, task });
      }
      onClose();
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  }

  const title = state.mode === 'new' ? '서브에이전트 추가' : state.mode === 'link' ? '기존 세션을 팀에 연결' : `${editing!.title} · ${editing!.parentId ? '역할과 작업' : '리더 설명'}`;
  const isLeadEdit = editing && !editing.parentId;
  const can = state.mode === 'link' ? !!pick : true;

  return (
    <Modal open onClose={onClose} title={title}>
      <div className="space-y-4 p-5">
        {state.mode === 'new' && (
          <>
            <div className="grid grid-cols-2 gap-2">
              {(['claude', 'codex'] as const).map((a) => {
                const info = agents.find((x) => x.agent === a);
                return (
                  <button key={a} onClick={() => setAgent(a)} disabled={info && !info.available}
                    className={clsx('flex items-center gap-2.5 rounded-ctl border px-3 py-2.5 text-left disabled:opacity-40', agent === a ? 'border-ink bg-surface shadow-soft' : 'border-line hover:bg-tint')}>
                    <AgentMark agent={a} size={16} />
                    <span className="text-[13.5px] font-medium">{agentLabel(a)}</span>
                  </button>
                );
              })}
            </div>
            <Field label="이름">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${base}-code`} className={inputCls} />
            </Field>
          </>
        )}
        {state.mode === 'link' && (
          <Field label="연결할 세션">
            <div className="max-h-[220px] space-y-1 overflow-y-auto rounded-ctl border border-line p-1">
              {candidates.length ? candidates.map((c) => (
                <button key={c.id} onClick={() => setPick(c.id)}
                  className={clsx('flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left', pick === c.id ? 'bg-tint ring-1 ring-line-strong' : 'hover:bg-tint')}>
                  <AgentMark agent={c.agent} size={14} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-medium">{c.title}</span>
                    <span className="block truncate font-mono text-[11px] text-faint">{shortPath(c.cwd, home)}</span>
                  </span>
                </button>
              )) : <div className="px-3 py-6 text-center text-[13px] text-faint">연결할 수 있는 세션이 없습니다</div>}
            </div>
          </Field>
        )}
        {!isLeadEdit && (
          <Field label="역할" hint="연결선 위에 표시됩니다">
            <input value={role} onChange={(e) => setRole(e.target.value)} placeholder="예: 코드 작업, 그림 작업, PPT 디자인" className={inputCls} />
          </Field>
        )}
        <Field label={isLeadEdit ? '팀 목표' : '세부 작업'} hint={isLeadEdit ? undefined : '에이전트가 계속 참고합니다'}>
          <textarea value={task} onChange={(e) => setTask(e.target.value)} rows={4}
            placeholder={isLeadEdit ? '예: SocialGaze 논문 완성' : '예: 실험 코드를 정리하고 Figure 3용 결과를 다시 뽑아 줘'}
            className={clsx(inputCls, 'h-auto resize-none py-2 leading-relaxed')} />
        </Field>
        {state.mode === 'new' && (
          <Field label="작업 폴더">
            <input value={cwd} onChange={(e) => setCwd(e.target.value)} className={clsx(inputCls, 'font-mono text-[12.5px]')} />
          </Field>
        )}
        {state.mode !== 'edit' && (
          <label className="flex items-center gap-2 text-[13px] text-muted">
            <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} className="size-4 accent-[var(--ink)]" />
            세부 작업을 바로 시작
          </label>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>취소</Button>
          <Button variant="ink" disabled={busy || !can} onClick={submit}>
            {busy && <Loader2 size={14} className="animate-spin" />}{state.mode === 'new' ? '추가' : state.mode === 'link' ? '연결' : '저장'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

const inputCls = 'h-10 w-full rounded-[10px] border border-line bg-bg px-3 text-[13.5px] outline-none focus:border-line-strong placeholder:text-faint';

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-2 text-[12.5px] font-semibold text-muted">{label}{hint && <span className="font-normal text-faint">{hint}</span>}</div>
      {children}
    </div>
  );
}
