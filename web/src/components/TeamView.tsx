// Team page: a team is built here from sessions that are already open. The main agent (lead) sits in the
// middle, sub-agents around it (a sub-agent can have sub-agents of its own), and hand-offs between them are
// drawn as live edges. Nodes can be dragged; the canvas pans and zooms. Clicking a node opens its
// conversation in a pane on the right.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import clsx from 'clsx';
import {
  Plus, X, Maximize2, Minus, Network, Square, Send, MoreHorizontal, ExternalLink, Pencil, Unlink, CornerDownLeft, Crown, Loader2,
  ArrowLeft, Users, Trash2, Target, UserPlus, Maximize,
} from 'lucide-react';
import type { AgentKind, SessionMeta, Team, TeamMemberRef, TimelineEvent } from '../../../shared/types';
import { useStore, actions, api, toast, watchSessions, goSession, teamOf, type LiveEvent } from '../store';
import { AgentMark, Button, Modal, StatusDot, stateText, Floating, agentLabel, shortPath } from './ui';
import { Composer } from './Composer';
import { SessionView } from './SessionView';

type Pt = { x: number; y: number };
const LEAD_W = 300;
const NODE_W = 216;

function defaultPos(i: number, n: number): Pt {
  const a = -Math.PI / 2 + Math.PI / n + (2 * Math.PI * i) / n;
  return { x: Math.round(Math.cos(a) * 480), y: Math.round(Math.sin(a) * 340) };
}

function loadLayout(teamId: string): Record<string, Pt> {
  try { return JSON.parse(localStorage.getItem(`team:${teamId}`) ?? '{}'); } catch { return {}; }
}

/** control point of the edge lead -> member, bent a little so lines do not look rigid */
function ctrl(a: Pt, b: Pt): Pt {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const dx = b.x - a.x, dy = b.y - a.y;
  return { x: mx - dy * 0.12, y: my + dx * 0.12 };
}
const qpath = (a: Pt, c: Pt, b: Pt) => `M${a.x},${a.y} Q${c.x},${c.y} ${b.x},${b.y}`;

type Member = { s: SessionMeta; ref: TeamMemberRef };

/**
 * Who each member works under: its parent sub-agent, or the lead (null). A parent that is no longer
 * shown (left the team, archived) hands its place to its own parent, the same way the server does.
 */
function managers(team: Team, members: Member[]): Map<string, string | null> {
  const shown = new Set(members.map((m) => m.s.id));
  const parentOf = new Map(team.members.map((m) => [m.sessionId, m.parentId]));
  const out = new Map<string, string | null>();
  for (const m of members) {
    let p = m.ref.parentId;
    for (let n = 0; p && !shown.has(p) && n < 50; n++) p = parentOf.get(p);
    out.set(m.s.id, p && shown.has(p) && p !== m.s.id ? p : null);
  }
  return out;
}

/** members in tree order (each one followed by those under it), with their depth */
function treeOrder(members: Member[], boss: Map<string, string | null>): { m: Member; depth: number }[] {
  const out: { m: Member; depth: number }[] = [];
  const walk = (id: string | null, depth: number) => {
    for (const m of members) if (boss.get(m.s.id) === id && !out.some((x) => x.m === m)) { out.push({ m, depth }); walk(m.s.id, depth + 1); }
  };
  walk(null, 0);
  return out;
}

type ModalState =
  | { mode: 'lead' }
  | { mode: 'add'; parentId?: string }
  | { mode: 'edit'; m: Member }
  | { mode: 'goal' };

export function TeamPage({ id, onBack }: { id: string; onBack: () => void }) {
  const team = useStore((s) => s.teams[id]);
  const sessions = useStore((s) => s.sessions);
  const agents = useStore((s) => s.agents);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  // the conversation open in the right pane
  const [open, setOpen] = useState<string | null>(null);
  // the agent the bottom composer talks to: shown only after "지시" on a card
  const [talk, setTalk] = useState<string | null>(null);
  const talkBox = useRef<HTMLDivElement>(null);
  useEffect(() => { if (talk && !sessions[talk]) setTalk(null); }, [talk, sessions]);
  // the right pane has its own composer: no need for a second one for the same agent
  useEffect(() => { if (open && open === talk) setTalk(null); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (talk) requestAnimationFrame(() => talkBox.current?.querySelector('textarea')?.focus()); }, [talk]);
  const [paneW, setPaneW] = useState(() => Number(localStorage.getItem('teamPane')) || Math.round(Math.min(680, window.innerWidth * 0.42)));
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open && !sessions[open]) setOpen(null); }, [open, sessions]);
  const resize = (e: RPointerEvent) => {
    const el = row.current;
    if (!el) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => setPaneW(Math.round(Math.max(360, Math.min(r.width - 320, r.right - ev.clientX))));
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
      setPaneW((w) => { localStorage.setItem('teamPane', String(w)); return w; });
    };
    document.body.style.cursor = 'col-resize';
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  if (!team) return <div className="grid h-full place-items-center text-faint">팀을 찾을 수 없습니다</div>;
  const lead = team.leadId ? sessions[team.leadId] : undefined;
  const members: Member[] = team.members.map((ref) => ({ s: sessions[ref.sessionId], ref })).filter((m) => m.s && !m.s.archived);
  const target = talk ? sessions[talk] : undefined;
  const targetInfo = agents.find((a) => a.agent === target?.agent);
  const instruct = (sid: string) => { if (open === sid) return; setTalk((t) => (t === sid ? null : sid)); };

  return (
    <div className="flex h-full min-w-0 flex-col">
      <header className="pt-safe z-20 border-b border-line bg-bg/85 backdrop-blur-md">
        <div className="flex items-center gap-2 px-3 py-2 sm:px-5">
          <button onClick={onBack} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint md:hidden"><ArrowLeft size={19} /></button>
          <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-tint text-muted"><Users size={16} /></span>
          <div className="min-w-0 flex-1">
            {editingName ? (
              <input autoFocus defaultValue={team.name}
                onBlur={(e) => { setEditingName(false); const v = e.target.value.trim(); if (v && v !== team.name) actions.updateTeam(id, { name: v }).catch((x) => toast(x.message, 'error')); }}
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditingName(false); }}
                className="w-full rounded-[7px] border border-line bg-surface px-2 py-0.5 text-[15px] font-semibold outline-none" />
            ) : (
              <div className="truncate text-[15px] font-semibold" onDoubleClick={() => setEditingName(true)}>{team.name}</div>
            )}
            <div className="flex items-center gap-1.5 truncate text-[12px] text-faint">
              <span>메인 {lead ? <b className="font-medium text-muted">{lead.title}</b> : '없음'}</span>
              <span>·</span><span>서브 {members.length}명</span>
              {team.goal && <><span>·</span><span className="truncate" title={team.goal}>{team.goal.split('\n')[0]}</span></>}
            </div>
          </div>
          <Button size="sm" variant="outline" onClick={() => setModal({ mode: 'goal' })} className="max-sm:hidden"><Target size={14} />팀 목표</Button>
          <div className="relative">
            <button ref={menuBtn} onClick={() => setMenu((m) => !m)} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint"><MoreHorizontal size={18} /></button>
            <Floating anchor={menuBtn} open={menu} onClose={closeMenu} align="right" className="w-[220px]">
                <Item icon={<Pencil size={14} />} onClick={() => { setMenu(false); setEditingName(true); }}>이름 바꾸기</Item>
                <Item icon={<Target size={14} />} onClick={() => { setMenu(false); setModal({ mode: 'goal' }); }}>팀 목표 수정</Item>
                <Item icon={<Crown size={14} />} onClick={() => { setMenu(false); setModal({ mode: 'lead' }); }}>{lead ? '메인 에이전트 바꾸기' : '메인 에이전트 지정'}</Item>
                <Item icon={<Trash2 size={14} />} danger onClick={() => {
                  setMenu(false);
                  if (confirm(`'${team.name}' 팀을 해체할까요? 세션과 대화는 그대로 남습니다.`)) { actions.removeTeam(id).then(onBack).catch((e) => toast(e.message, 'error')); }
                }}>팀 해체</Item>
            </Floating>
          </div>
        </div>
      </header>

      <div ref={row} className="flex min-h-0 flex-1">
        <div className={clsx('flex min-w-0 flex-1 flex-col', open && 'max-lg:hidden')}>
      <div className="min-h-0 flex-1">
        <TeamCanvas team={team} lead={lead} members={members} setModal={setModal} open={open} onOpen={(sid) => setOpen((o) => (o === sid ? null : sid))} talk={talk} onInstruct={instruct} />
      </div>

      {target && (
        <div ref={talkBox} className="pb-safe rise border-t border-line bg-bg"
          onKeyDown={(e) => { if (e.key === 'Escape' && !(e.target as HTMLTextAreaElement).value) setTalk(null); }}>
          <div className="mx-auto flex max-w-[860px] items-center gap-2 px-5 pt-2">
            <div className="min-w-0 flex-1 truncate text-[12px] text-faint">
              <span className="mr-1 inline-block align-[-1px]"><AgentMark agent={target.agent} size={12} /></span>
              {target.id === lead?.id ? '메인 ' : ''}<b className="font-semibold text-muted">{target.title}</b>에게 지시
              {target.id === lead?.id && (
                <span className="max-sm:hidden"> · {lead.agent === 'claude' ? '메인 에이전트가 서브에이전트에게 일을 나눠 맡깁니다' : 'Codex는 자동 위임을 못 하니, 각 카드의 "지시"로 직접 맡기세요'}</span>
              )}
            </div>
            <button onClick={() => setTalk(null)} title="닫기 (빈 입력창에서 Esc)" aria-label="입력창 닫기"
              className="grid size-7 shrink-0 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-fg"><X size={16} /></button>
          </div>
          <Composer session={target} info={targetInfo} />
        </div>
      )}
        </div>
        {open && sessions[open] && (
          <div className="relative h-full min-w-0 shrink-0 border-l border-line max-lg:w-full lg:w-[var(--pane)]" style={{ ['--pane' as any]: `${paneW}px` }}>
            <div onPointerDown={resize} title="끌어서 너비 조절"
              className="absolute -left-1 top-0 z-30 h-full w-2 cursor-col-resize hover:bg-line-strong/60 max-lg:hidden" />
            <SessionView key={open} id={open} embedded onBack={() => setOpen(null)} />
          </div>
        )}
      </div>
      {modal && <TeamModal team={team} lead={lead} state={modal} onClose={() => setModal(null)} />}
    </div>
  );
}

function TeamCanvas({ team, lead, members, setModal, open, onOpen, talk, onInstruct }: {
  team: Team; lead?: SessionMeta; members: Member[]; setModal: (m: ModalState) => void; open: string | null; onOpen: (id: string) => void;
  talk: string | null; onInstruct: (id: string) => void;
}) {
  const data = useStore((s) => s.data);
  const LEAD = lead?.id ?? '__lead';
  const ids = useMemo(() => [...(lead ? [lead.id] : []), ...members.map((m) => m.s.id)], [lead, members]);
  useEffect(() => watchSessions(ids), [ids.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const boss = useMemo(() => managers(team, members), [team, members]);
  const mgr = (id: string) => boss.get(id) ?? LEAD;
  const kids = (id: string) => members.filter((m) => mgr(m.s.id) === id);
  const byId = new Map<string, SessionMeta>([...(lead ? [[lead.id, lead] as const] : []), ...members.map((m) => [m.s.id, m.s] as const)]);

  const [layout, setLayout] = useState<Record<string, Pt>>(() => loadLayout(team.id));
  // where a node sits until it is dragged: the lead's sub-agents in a ring, deeper ones fanned out
  // further along the line from their manager
  const defaults = useMemo(() => {
    const out: Record<string, Pt> = {};
    const at = (id: string): Pt => (id === LEAD ? layout.__lead ?? { x: 0, y: 0 } : layout[id] ?? out[id] ?? { x: 0, y: 0 });
    const top = kids(LEAD);
    top.forEach((m, i) => { out[m.s.id] = defaultPos(i, top.length); });
    const walk = (id: string, from: Pt, depth: number) => {
      const me = at(id);
      const cs = kids(id);
      if (id !== LEAD) {
        const a = Math.atan2(me.y - from.y, me.x - from.x);
        cs.forEach((c, j) => {
          const t = a + (j - (cs.length - 1) / 2) * 0.75;
          out[c.s.id] = { x: Math.round(me.x + Math.cos(t) * 400), y: Math.round(me.y + Math.sin(t) * 300) };
        });
      }
      if (depth < 20) for (const c of cs) walk(c.s.id, me, depth + 1);
    };
    walk(LEAD, { x: 0, y: 0 }, 0);
    return out;
  }, [layout, members, boss, LEAD]); // eslint-disable-line react-hooks/exhaustive-deps
  const pos = (id: string): Pt => (id === LEAD ? layout.__lead ?? { x: 0, y: 0 } : layout[id] ?? defaults[id] ?? { x: 0, y: 0 });
  const saveLayout = (next: Record<string, Pt>) => { setLayout(next); localStorage.setItem(`team:${team.id}`, JSON.stringify(next)); };

  const box = useRef<HTMLDivElement>(null);
  // measured on the wrapper, which stays mounted when the view switches between graph and list
  const wrap = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const fitted = useRef(false);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    let lastW = el.clientWidth;
    const ro = new ResizeObserver(() => {
      // keep what was in the middle in the middle when the right pane opens or closes
      const dw = el.clientWidth - lastW;
      lastW = el.clientWidth;
      if (dw && fitted.current) setView((v) => ({ ...v, x: v.x + dw / 2 }));
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const viewFor = (pts: Pt[]) => {
    const minX = Math.min(...pts.map((p) => p.x)) - LEAD_W / 2 - 30, maxX = Math.max(...pts.map((p) => p.x)) + LEAD_W / 2 + 30;
    const minY = Math.min(...pts.map((p) => p.y)) - 140, maxY = Math.max(...pts.map((p) => p.y)) + 140;
    const top = 60; // room for the toolbar
    const k = Math.max(0.4, Math.min(1, size.w / (maxX - minX), (size.h - top) / (maxY - minY)));
    return { k, x: size.w / 2 - ((minX + maxX) / 2) * k, y: top + (size.h - top) / 2 - ((minY + maxY) / 2) * k };
  };
  const fit = () => {
    if (!size.w) return;
    setView(viewFor([pos(LEAD), ...members.map((m) => pos(m.s.id))]));
  };
  // fit once the new layout has rendered (a fit right after setLayout would still see the old one)
  const fitAfter = useRef(false);
  useEffect(() => { if (fitAfter.current) { fitAfter.current = false; fit(); } }, [layout]); // eslint-disable-line react-hooks/exhaustive-deps

  /** lay the team out as a tree, top-down: the lead on top, each agent centred over the ones under it */
  const anim = useRef(0);
  const arrange = () => {
    const GAP_X = 56, GAP_Y = 210;
    const span = new Map<string, number>();
    const measure = (id: string, depth: number): number => {
      const cs = depth < 20 ? kids(id) : [];
      const sum = cs.reduce((a, c) => a + measure(c.s.id, depth + 1), 0) + Math.max(0, cs.length - 1) * GAP_X;
      const v = Math.max(id === LEAD ? LEAD_W : NODE_W, sum);
      span.set(id, v);
      return v;
    };
    measure(LEAD, 0);
    const target: Record<string, Pt> = { __lead: { x: 0, y: 0 } };
    const place = (id: string, cx: number, y: number, depth: number) => {
      if (depth >= 20) return;
      const cs = kids(id);
      let x = cx - (cs.reduce((a, c) => a + span.get(c.s.id)!, 0) + Math.max(0, cs.length - 1) * GAP_X) / 2;
      for (const c of cs) {
        const w = span.get(c.s.id)!;
        target[c.s.id] = { x: Math.round(x + w / 2), y: y + GAP_Y };
        place(c.s.id, x + w / 2, y + GAP_Y, depth + 1);
        x += w + GAP_X;
      }
    };
    place(LEAD, 0, 0, 0);

    // glide there, the view following, instead of jumping
    const ids = ['__lead', ...members.map((m) => m.s.id)];
    const from: Record<string, Pt> = Object.fromEntries(ids.map((k) => [k, k === '__lead' ? pos(LEAD) : pos(k)]));
    const v0 = view, v1 = size.w ? viewFor(Object.values(target)) : view;
    const t0 = performance.now(), dur = 380;
    cancelAnimationFrame(anim.current);
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - t, 3);
      const mix = (a: number, b: number) => a + (b - a) * e;
      if (t < 1) {
        setLayout((l) => ({ ...l, ...Object.fromEntries(ids.map((k) => [k, { x: Math.round(mix(from[k].x, target[k].x)), y: Math.round(mix(from[k].y, target[k].y)) }])) }));
        setView({ k: mix(v0.k, v1.k), x: mix(v0.x, v1.x), y: mix(v0.y, v1.y) });
        anim.current = requestAnimationFrame(step);
      } else {
        saveLayout(target);
        setView(v1);
      }
    };
    anim.current = requestAnimationFrame(step);
  };
  useEffect(() => () => cancelAnimationFrame(anim.current), []);
  useEffect(() => { if (size.w && !fitted.current) { fitted.current = true; fit(); } }, [size.w]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (fitted.current) fit(); }, [members.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- pan / drag ----
  const drag = useRef<{ kind: 'pan' | 'node'; id?: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  // a drag that just ended must not count as a click that opens the node
  const dragged = useRef(false);
  const openNode = (id: string) => { if (!dragged.current) onOpen(id); };
  const onDown = (e: RPointerEvent, id?: string) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button,textarea,input,a')) return;
    const p = id ? pos(id) : { x: view.x, y: view.y };
    drag.current = { kind: id ? 'node' : 'pan', id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    e.stopPropagation();
  };
  const onMove = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    const key = d.id === LEAD ? '__lead' : d.id!;
    if (d.kind === 'pan') setView((v) => ({ ...v, x: d.ox + dx, y: d.oy + dy }));
    else setLayout((l) => ({ ...l, [key]: { x: Math.round(d.ox + dx / view.k), y: Math.round(d.oy + dy / view.k) } }));
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) { dragged.current = true; setTimeout(() => { dragged.current = false; }, 0); }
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

  const compact = size.w > 0 && size.w < 460;
  const leadPos = pos(LEAD);

  const toolbar = (
    <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
      {!lead && <Button size="sm" variant="ink" onClick={() => setModal({ mode: 'lead' })}><Crown size={14} /> 메인 에이전트 지정</Button>}
      <Button size="sm" variant={lead ? 'ink' : 'outline'} onClick={() => setModal({ mode: 'add' })}><UserPlus size={14} /> 서브에이전트 추가</Button>
    </div>
  );

  const leadNode = (drag?: (e: RPointerEvent) => void) => lead
    ? <Node s={lead} team={team} lead task={team.goal} data={data[lead.id]} onDragStart={drag} onEdit={() => setModal({ mode: 'goal' })}
      selected={open === lead.id} onOpen={() => openNode(lead.id)} talking={talk === lead.id} onInstruct={() => onInstruct(lead.id)} onAddSub={() => setModal({ mode: 'add' })} subs={kids(lead.id).length} />
    : <LeadSlot onPick={() => setModal({ mode: 'lead' })} onDragStart={drag} />;

  const memberNode = (m: Member, drag?: (e: RPointerEvent) => void) => {
    const up = mgr(m.s.id);
    return (
      <Node s={m.s} team={team} role={m.ref.role} task={m.ref.task} data={data[m.s.id]} onDragStart={drag}
        onEdit={() => setModal({ mode: 'edit', m })} selected={open === m.s.id} onOpen={() => openNode(m.s.id)} talking={talk === m.s.id} onInstruct={() => onInstruct(m.s.id)}
        onAddSub={() => setModal({ mode: 'add', parentId: m.s.id })} subs={kids(m.s.id).length}
        manager={byId.get(up)} />
    );
  };

  return (
    <div ref={wrap} className="relative h-full min-h-0">
      {compact ? (
        <div ref={box} className="h-full overflow-y-auto px-4 py-4">
          <div className="mb-3">{toolbar}</div>
          {leadNode()}
          <div className="ml-6 border-l-2 border-dashed border-line-strong pl-4 pt-3">
            {(function tree(id: string): React.ReactNode {
              return kids(id).map((m) => (
                <div key={m.s.id} className="relative mb-3">
                  <span className={clsx('absolute -left-[18px] top-6 h-0.5 w-4', m.s.state === 'running' ? 'bg-ok' : 'bg-line-strong')} />
                  {memberNode(m)}
                  {kids(m.s.id).length > 0 && <div className="ml-6 mt-3 border-l-2 border-dashed border-line-strong pl-4">{tree(m.s.id)}</div>}
                </div>
              ));
            })(LEAD)}
            {!members.length && <EmptyTeam hasLead={!!lead} />}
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
              <IconBtn title="정렬 (메인 아래로 서브를 줄 세우기)" onClick={arrange}><Network size={14} /></IconBtn>
              <IconBtn title="화면에 맞추기" onClick={fit}><Maximize2 size={14} /></IconBtn>
              <IconBtn title="배치 초기화" onClick={() => { fitAfter.current = true; saveLayout({}); }}><CornerDownLeft size={14} /></IconBtn>
            </div>
          </div>
          {!members.length && (
            <div className="pointer-events-none absolute inset-x-0 bottom-6 z-10 flex justify-center"><EmptyTeam hasLead={!!lead} /></div>
          )}
          <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
            <svg className="absolute left-0 top-0 overflow-visible" width="1" height="1">
              {members.map(({ s: m }) => {
                const p = pos(m.id);
                const from = pos(mgr(m.id));
                const c = ctrl(from, p);
                const busy = m.state === 'running' || m.state === 'starting';
                const warn = m.pending > 0 || m.state === 'waiting';
                const color = !lead ? 'var(--border-strong)' : warn ? 'var(--warn)' : m.state === 'error' ? 'var(--err)' : busy ? `var(--${m.agent})` : 'var(--border-strong)';
                return (
                  <g key={m.id}>
                    {busy && lead && <path d={qpath(from, c, p)} fill="none" stroke={color} strokeOpacity=".18" strokeWidth="10" strokeLinecap="round" />}
                    <path d={qpath(from, c, p)} fill="none" stroke={color} strokeWidth={busy || warn ? 2.2 : 1.6}
                      strokeDasharray={lead ? undefined : '5 6'}
                      className={clsx(lead && busy && 'edge-flow', lead && warn && 'edge-wait')} strokeLinecap="round" />
                  </g>
                );
              })}
              {lead && pulses.map((pl) => {
                const sender = byId.get(pl.from);
                if (!sender || !byId.has(pl.to)) return null;
                const a = pos(pl.from), b = pos(pl.to);
                // follow the drawn edge when there is one between the two
                const c = mgr(pl.from) === pl.to ? ctrl(b, a) : ctrl(a, b);
                const d = qpath(a, c, b);
                const color = `var(--${sender.agent})`;
                return (
                  <g key={pl.key} className="pulse-travel">
                    <circle r="9" fill={color} opacity=".25"><animateMotion dur="1.2s" fill="freeze" path={d} /></circle>
                    <circle r="4.5" fill={color}><animateMotion dur="1.2s" fill="freeze" path={d} /></circle>
                  </g>
                );
              })}
            </svg>
            <div className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: leadPos.x, top: leadPos.y, width: LEAD_W }}>
              {leadNode((e) => onDown(e, LEAD))}
            </div>
            {members.map((m) => {
              const p = pos(m.s.id);
              return (
                <div key={m.s.id} className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: p.x, top: p.y, width: NODE_W }}>
                  {memberNode(m, (e) => onDown(e, m.s.id))}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function LeadSlot({ onPick, onDragStart }: { onPick: () => void; onDragStart?: (e: RPointerEvent) => void }) {
  return (
    <div onPointerDown={onDragStart}
      className="rounded-card border-2 border-dashed border-line-strong bg-surface/70 px-5 py-6 text-center backdrop-blur">
      <span className="mx-auto grid size-9 place-items-center rounded-full bg-tint text-muted"><Crown size={17} /></span>
      <div className="mt-2 text-[14px] font-semibold">메인 에이전트</div>
      <div className="mt-0.5 text-[12.5px] text-faint">열려 있는 세션 중 하나를 골라 팀의 중심으로 둡니다</div>
      <Button size="sm" variant="ink" className="mt-3" onClick={onPick}>세션 고르기</Button>
    </div>
  );
}

function EmptyTeam({ hasLead }: { hasLead: boolean }) {
  return (
    <div className="max-w-[380px] rounded-card border border-dashed border-line-strong bg-surface/80 px-4 py-3 text-center text-[13px] text-muted backdrop-blur">
      {hasLead
        ? '서브에이전트를 추가하면 메인 에이전트가 일을 나눠 맡기고, 결과가 이 화면에서 오가는 게 보입니다.'
        : '메인 에이전트를 정하고 서브에이전트를 붙이세요. 지금 열려 있는 세션에서 고르거나 새로 만들 수 있습니다.'}
    </div>
  );
}

function IconBtn({ children, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...p} className="grid size-7 place-items-center rounded-[7px] text-muted hover:bg-tint hover:text-fg">{children}</button>;
}

function Node({ s, team, lead, role, task, data, onDragStart, onEdit, selected, onOpen, onAddSub, subs = 0, manager, talking, onInstruct }: {
  s: SessionMeta; team: Team; lead?: boolean; role?: string; task?: string;
  data?: { events: TimelineEvent[]; live: Record<string, LiveEvent>; loaded: boolean };
  onDragStart?: (e: RPointerEvent) => void; onEdit: () => void;
  selected?: boolean; onOpen: () => void; onAddSub: () => void;
  /** the bottom composer is talking to this one */
  talking?: boolean; onInstruct: () => void;
  /** how many members work directly under this one */
  subs?: number;
  /** the agent this one works under */
  manager?: SessionMeta;
}) {
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  const busy = s.state === 'running' || s.state === 'starting';
  const warn = s.pending > 0 || s.state === 'waiting';
  const fail = (e: any) => toast(e?.message ?? String(e), 'error');


  return (
    <div onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => { if (!(e.target as HTMLElement).closest('button,textarea,input,a,[data-menu]')) onOpen(); }}
      title={[role && `역할: ${role}`, manager && manager.id !== team.leadId && `${manager.title} 아래`, task, !selected && '눌러서 오른쪽에 대화 열기'].filter(Boolean).join('\n')}
      className={clsx('rise cursor-pointer rounded-card border bg-surface shadow-card transition-shadow',
        warn ? 'border-warn/60' : busy ? (s.agent === 'claude' ? 'border-claude/50' : 'border-codex/50') : 'border-line',
        busy && 'node-glow', selected ? 'ring-2 ring-ink/70' : talking && 'ring-2 ring-ink/35')}
      style={busy ? { ['--glow' as any]: `var(--${s.agent})` } : undefined}>
      <div onPointerDown={onDragStart} className={clsx('flex items-center gap-2 px-3 pt-2.5', onDragStart && 'cursor-grab active:cursor-grabbing')}>
        <span className={clsx('grid size-7 shrink-0 place-items-center rounded-[9px]', s.agent === 'claude' ? 'bg-claude-soft' : 'bg-codex-soft')}>
          <AgentMark agent={s.agent} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <button onClick={onOpen} className={clsx('truncate text-left font-semibold hover:underline', lead ? 'text-[15px]' : 'text-[14px]')}>{s.title}</button>
            {lead && <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-ink px-1.5 py-px text-[10.5px] font-semibold text-ink-fg"><Crown size={10} />메인</span>}
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px] text-faint">
            <StatusDot s={s} className="size-1.5" />
            <span className={clsx('truncate', warn ? 'text-warn' : busy && 'text-ok')}>{stateText(s)}</span>
          </div>
        </div>
        <div data-menu className="relative">
          <button ref={menuBtn} onClick={() => setMenu((m) => !m)} className="grid size-7 place-items-center rounded-[7px] text-faint hover:bg-tint hover:text-fg"><MoreHorizontal size={16} /></button>
          <Floating anchor={menuBtn} open={menu} onClose={closeMenu} align="right" className="w-[230px]">
              <Item icon={<ExternalLink size={14} />} onClick={() => { setMenu(false); onOpen(); }}>오른쪽에 대화 열기</Item>
              <Item icon={<Maximize size={14} />} onClick={() => goSession(s.id)}>전체 화면으로 열기</Item>
              <Item icon={<UserPlus size={14} />} onClick={() => { setMenu(false); onAddSub(); }}>이 에이전트 아래에 서브에이전트 추가</Item>
              <Item icon={<Pencil size={14} />} onClick={() => { setMenu(false); onEdit(); }}>{lead ? '팀 목표 수정' : '역할 · 세부 작업 · 위치 수정'}</Item>
              {!lead && (
                <Item icon={<Crown size={14} />} onClick={() => { setMenu(false); actions.updateTeam(team.id, { leadId: s.id }).catch(fail); }}>메인 에이전트로 지정</Item>
              )}
              {!lead && manager && (
                <Item icon={<CornerDownLeft size={14} />} onClick={() => { setMenu(false); actions.forward(s.id, manager.id).then(() => toast(`${manager.title}에게 결과를 전달했습니다`)).catch(fail); }}>
                  최근 결과를 {manager.id === team.leadId ? '메인' : '상위 에이전트'}에게 전달
                </Item>
              )}
              <Item icon={<Unlink size={14} />} danger onClick={() => {
                setMenu(false);
                if (!lead && subs > 0 && !confirm(`${s.title}를 팀에서 뺄까요? 아래에 있던 ${subs}명은 한 단계 위로 옮겨집니다.`)) return;
                (lead ? actions.updateTeam(team.id, { leadId: null }) : actions.removeMember(team.id, s.id)).catch(fail);
              }}>{lead ? '메인 에이전트에서 내리기' : '팀에서 빼기'}</Item>
          </Floating>
        </div>
      </div>

        <div className="flex items-center gap-0.5 px-2 pb-2 pt-1.5">
          <Button size="sm" variant="ghost" onClick={onInstruct} disabled={selected} className={clsx(talking && 'bg-tint text-fg')}
            title={selected ? '오른쪽 대화에서 바로 지시할 수 있습니다' : talking ? '아래 입력창 닫기' : '아래 입력창에서 지시하기'}><Send size={13} />지시</Button>
          <Button size="sm" variant="ghost" onClick={onOpen}><ExternalLink size={13} />{selected ? '닫기' : '열기'}</Button>
          <button onClick={onAddSub} title="이 에이전트 아래에 서브에이전트 추가"
            className="grid size-7 place-items-center rounded-[7px] text-faint hover:bg-tint hover:text-fg"><UserPlus size={14} /></button>
          {(busy || warn) && <button onClick={() => actions.interrupt(s.id)} title="중단" className="ml-auto grid size-7 place-items-center rounded-[7px] text-err hover:bg-tint"><Square size={11} fill="currentColor" /></button>}
        </div>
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

// ---------------- pick lead / add / edit / goal ----------------

/** open sessions that are not in another team */
function useCandidates(team: Team) {
  const sessions = useStore((s) => s.sessions);
  const teams = useStore((s) => s.teams);
  return useMemo(() => Object.values(sessions)
    .filter((s) => !s.archived && !teamOf(teams, s.id))
    .sort((a, b) => b.updatedAt - a.updatedAt), [sessions, teams, team]); // eslint-disable-line react-hooks/exhaustive-deps
}

function SessionPicker({ list, pick, setPick }: { list: SessionMeta[]; pick: string | null; setPick: (id: string) => void }) {
  const home = useStore((s) => s.home);
  return (
    <div className="max-h-[240px] space-y-1 overflow-y-auto rounded-ctl border border-line p-1">
      {list.length ? list.map((c) => (
        <button key={c.id} onClick={() => setPick(c.id)}
          className={clsx('flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left', pick === c.id ? 'bg-tint ring-1 ring-line-strong' : 'hover:bg-tint')}>
          <AgentMark agent={c.agent} size={14} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13.5px] font-medium">{c.title}</span>
            <span className="block truncate font-mono text-[11px] text-faint">{shortPath(c.cwd, home)}</span>
          </span>
          <StatusDot s={c} className="size-1.5" />
        </button>
      )) : <div className="px-3 py-6 text-center text-[13px] text-faint">팀에 넣을 수 있는 열린 세션이 없습니다<br />(다른 팀에 속한 세션은 그 팀에서 먼저 빼 주세요)</div>}
    </div>
  );
}

function TeamModal({ team, lead, state, onClose }: { team: Team; lead?: SessionMeta; state: ModalState; onClose: () => void }) {
  const agents = useStore((s) => s.agents);
  const sessions = useStore((s) => s.sessions);
  const members: Member[] = team.members.map((ref) => ({ s: sessions[ref.sessionId], ref })).filter((m) => m.s && !m.s.archived);
  const order = treeOrder(members, managers(team, members));
  const defaultCwd = useStore((s) => s.defaultCwd);
  const candidates = useCandidates(team);
  const editing = state.mode === 'edit' ? state.m : null;
  const [tab, setTab] = useState<'open' | 'new'>('open');
  const [pick, setPick] = useState<string | null>(null);
  const [agent, setAgent] = useState<AgentKind>(lead?.agent === 'codex' ? 'claude' : lead ? 'codex' : 'claude');
  const [name, setName] = useState('');
  const [role, setRole] = useState(editing?.ref.role ?? '');
  const [task, setTask] = useState(editing?.ref.task ?? '');
  const [teamName, setTeamName] = useState(team.name);
  const [goal, setGoal] = useState(team.goal ?? '');
  const [cwd, setCwd] = useState(lead?.cwd ?? defaultCwd);
  const [start, setStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [parent, setParent] = useState<string>(
    state.mode === 'add' ? state.parentId ?? '' : editing ? managers(team, members).get(editing.s.id) ?? '' : '');
  // a member cannot move under itself or under someone already below it
  const below = new Set<string>();
  if (editing) {
    below.add(editing.s.id);
    for (let grew = true; grew;) {
      grew = false;
      for (const m of members) if (m.ref.parentId && below.has(m.ref.parentId) && !below.has(m.s.id)) { below.add(m.s.id); grew = true; }
    }
  }
  const parentS = parent ? sessions[parent] : lead;
  const base = (lead?.title ?? team.name).split(/[-_ ]/)[0] || team.name;

  async function submit() {
    setBusy(true);
    try {
      if (state.mode === 'lead') {
        if (!pick) return;
        await actions.updateTeam(team.id, { leadId: pick });
      } else if (state.mode === 'goal') {
        await actions.updateTeam(team.id, { name: teamName, goal });
      } else if (state.mode === 'edit') {
        await actions.setMember(team.id, editing!.s.id, { role, task, parentId: parent || null });
      } else if (tab === 'open') {
        if (!pick) return;
        await actions.setMember(team.id, pick, { role, task, parentId: parent || null, start: start && !!task.trim() });
      } else {
        await api<SessionMeta>('/api/sessions', {
          json: { agent, cwd, title: name.trim() || `${base}-${role.trim() || 'sub'}`, teamId: team.id, parentId: parent || undefined, role, task, start: start && !!task.trim() },
        });
      }
      onClose();
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  }

  const title = state.mode === 'lead' ? (lead ? '메인 에이전트 바꾸기' : '메인 에이전트 지정')
    : state.mode === 'goal' ? '팀 이름과 목표'
    : state.mode === 'edit' ? `${editing!.s.title} · 역할과 세부 작업`
    : parent && sessions[parent] ? `${sessions[parent].title} 아래에 서브에이전트 추가` : '서브에이전트 추가';
  const can = state.mode === 'lead' || (state.mode === 'add' && tab === 'open') ? !!pick : true;

  return (
    <Modal open onClose={onClose} title={title}>
      <div className="space-y-4 p-5">
        {state.mode === 'lead' && (
          <>
            <p className="text-[13px] leading-relaxed text-muted">메인 에이전트는 팀의 중심입니다. 서브에이전트들에게 일을 나눠 맡기고 결과를 모읍니다 (Claude Code는 자동으로, Codex는 직접 지시).</p>
            <SessionPicker list={candidates} pick={pick} setPick={setPick} />
          </>
        )}

        {state.mode === 'goal' && (
          <>
            <Field label="팀 이름"><input value={teamName} onChange={(e) => setTeamName(e.target.value)} className={inputCls} /></Field>
            <Field label="팀 목표" hint="메인 에이전트가 계속 참고합니다">
              <textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={7}
                placeholder="예: CVPR 논문 리버틀과 랩세미나 발표 준비. 수치는 반올림 전 값과 출처가 있어야 채택…"
                className={clsx(inputCls, 'h-auto resize-y py-2 leading-relaxed')} />
            </Field>
          </>
        )}

        {state.mode === 'add' && (
          <>
            <div className="flex rounded-[10px] border border-line bg-surface p-0.5">
              {([['open', '열린 세션에서 고르기'], ['new', '새 세션 만들기']] as const).map(([k, l]) => (
                <button key={k} onClick={() => { setTab(k); setStart(k === 'new'); }}
                  className={clsx('h-8 flex-1 rounded-[8px] text-[13px] font-medium', tab === k ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>{l}</button>
              ))}
            </div>
            {tab === 'open' ? <SessionPicker list={candidates} pick={pick} setPick={setPick} /> : (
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
                <Field label="이름"><input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${base}-code`} className={inputCls} /></Field>
                <Field label="작업 폴더"><input value={cwd} onChange={(e) => setCwd(e.target.value)} className={clsx(inputCls, 'font-mono text-[12.5px]')} /></Field>
              </>
            )}
          </>
        )}

        {(state.mode === 'add' || state.mode === 'edit') && (
          <>
            <Field label="누구 아래에서 일할지" hint="이 에이전트에게서 일을 받고, 끝나면 결과를 보고합니다">
              <select value={parent} onChange={(e) => setParent(e.target.value)} className={inputCls}>
                <option value="">{lead ? `메인 에이전트 · ${lead.title}` : '메인 에이전트'}</option>
                {order.filter(({ m }) => !below.has(m.s.id)).map(({ m, depth }) => (
                  <option key={m.s.id} value={m.s.id}>{'\u00a0\u00a0'.repeat(depth + 1)}└ {m.s.title}{m.ref.role ? ` · ${m.ref.role}` : ''}</option>
                ))}
              </select>
              {parentS?.agent === 'codex' && (
                <div className="mt-1.5 text-[12px] leading-relaxed text-faint">Codex는 팀 도구가 없어 아래 에이전트에게 스스로 일을 나눠 주지 못합니다. 이 경우 각 카드의 "지시"로 직접 맡겨 주세요.</div>
              )}
            </Field>
            <Field label="역할" hint="카드 가운데에 표시됩니다">
              <input value={role} onChange={(e) => setRole(e.target.value)} placeholder="예: 실험·수치 담당" className={inputCls} />
            </Field>
            <Field label="세부 작업" hint="이 에이전트가 계속 참고합니다">
              <textarea value={task} onChange={(e) => setTask(e.target.value)} rows={6}
                placeholder="예: [담당] … [경로] … [보고 형식] … [금지] …"
                className={clsx(inputCls, 'h-auto resize-y py-2 leading-relaxed')} />
            </Field>
          </>
        )}
        {state.mode === 'add' && (
          <label className="flex items-start gap-2 text-[13px] text-muted">
            <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} className="mt-0.5 size-4 accent-[var(--ink)]" />
            <span>세부 작업을 첫 지시로 바로 보내기<br /><span className="text-[12px] text-faint">끄면 역할·작업만 알려 두고, 일은 상위 에이전트가 맡길 때 시작합니다</span></span>
          </label>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose}>취소</Button>
          <Button variant="ink" disabled={busy || !can} onClick={submit}>
            {busy && <Loader2 size={14} className="animate-spin" />}{state.mode === 'add' ? '추가' : state.mode === 'lead' ? '지정' : '저장'}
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
