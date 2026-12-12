import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { Plus, Settings, Archive, Search, WifiOff, Network, Crown, Users, MoreHorizontal, Pin } from 'lucide-react';
import type { AgentKind, SessionMeta, Team } from '../../../shared/types';
import { actions, teamOf, toast, useStore } from '../store';
import { AgentMark, StatusDot, ThemeToggle, basename, relTime, stateText } from './ui';
import { UsagePanel } from './Usage';
import { AccountBar } from './Account';
import { SessionMenu, TeamMenu, type MenuAt } from './SessionMenu';

export function Logo() {
  return (
    <div className="flex items-center gap-2">
      <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden>
        <rect x="2" y="2" width="28" height="28" rx="8" fill="var(--ink)" />
        <rect x="8" y="9" width="16" height="3.2" rx="1.6" fill="var(--claude)" />
        <rect x="8" y="14.4" width="11" height="3.2" rx="1.6" fill="var(--codex)" />
        <rect x="8" y="19.8" width="14" height="3.2" rx="1.6" fill="var(--ink-fg)" opacity=".55" />
      </svg>
      <span className="text-[15.5px] font-semibold tracking-tight">AgentDeck</span>
    </div>
  );
}

function Row({ s, active, onOpen, onMenu, menuOpen }: {
  s: SessionMeta; active: boolean; onOpen: (id: string) => void; onMenu: (at: MenuAt) => void; menuOpen: boolean;
}) {
  const teams = useStore((st) => st.teams);
  const t = teamOf(teams, s.id);
  return (
    <div className="group relative">
    <button onClick={() => onOpen(s.id)}
      onContextMenu={(e) => { e.preventDefault(); onMenu({ id: s.id, x: e.clientX, y: e.clientY }); }}
      className={clsx('flex w-full items-start gap-2.5 rounded-ctl px-2.5 py-2 text-left transition-colors',
        active ? 'bg-surface shadow-soft' : menuOpen ? 'bg-tint' : 'hover:bg-tint')}>
      <span className="mt-[3px]"><AgentMark agent={s.agent} size={14} /></span>
      <span className="min-w-0 flex-1">
        <span className={clsx('flex items-center gap-1 truncate pr-6 text-[13.5px]', s.unread || s.pending || s.held?.length ? 'font-semibold' : 'font-medium')}>
          {s.pinned && <Pin size={11} className="shrink-0 text-faint" />}<span className="truncate">{s.title}</span>
        </span>
        <span className="flex items-center gap-1.5 text-[11.5px] text-faint">
          <StatusDot s={s} className="size-1.5 shrink-0" />
          <span className={clsx('shrink-0 whitespace-nowrap', s.pending || s.held?.length ? 'text-warn' : s.state === 'running' && 'text-ok')}>{stateText(s)}</span>
          <span className="shrink-0">·</span>
          {t ? (
            <span className="flex min-w-0 items-center gap-0.5 truncate font-medium text-muted"
              title={`${t.team.name} · ${t.lead ? '메인 에이전트' : `서브에이전트${t.role ? ` (${t.role})` : ''}`}`}>
              {t.lead ? <Crown size={11} className="shrink-0" /> : <Network size={11} className="shrink-0" />}
              <span className="truncate">{t.team.name}</span>
            </span>
          ) : <span className="min-w-0 truncate">{basename(s.cwd)}</span>}
          <span className="ml-auto shrink-0 whitespace-nowrap pl-1">{relTime(s.updatedAt)}</span>
        </span>
      </span>
    </button>
    <button title="메뉴" aria-label="세션 메뉴"
      onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onMenu({ id: s.id, x: r.left, y: r.bottom + 4 }); }}
      className={clsx('absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-[7px] text-muted hover:bg-line hover:text-fg',
        menuOpen ? 'opacity-100' : 'opacity-0 focus:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-60')}>
      <MoreHorizontal size={15} />
    </button>
    </div>
  );
}

function TeamRow({ t, active, onOpen, onMenu, menuOpen }: { t: Team; active: boolean; onOpen: (id: string) => void; onMenu: (at: MenuAt) => void; menuOpen: boolean }) {
  const sessions = useStore((s) => s.sessions);
  const ids = [t.leadId, ...t.members.map((m) => m.sessionId)].filter((x): x is string => !!x && !!sessions[x]);
  const list = ids.map((i) => sessions[i]);
  const busy = list.filter((s) => s.state === 'running' || s.state === 'starting').length;
  const waiting = list.filter((s) => s.pending > 0 || s.state === 'waiting' || !!s.held?.length).length;
  const lead = t.leadId ? sessions[t.leadId] : undefined;
  return (
    <div className="group relative">
    <button onClick={() => onOpen(t.id)}
      onContextMenu={(e) => { e.preventDefault(); onMenu({ id: t.id, x: e.clientX, y: e.clientY }); }}
      className={clsx('flex w-full items-center gap-2.5 rounded-ctl px-2.5 py-2 text-left transition-colors', active ? 'bg-surface shadow-soft' : menuOpen ? 'bg-tint' : 'hover:bg-tint')}>
      <span className={clsx('grid size-[22px] shrink-0 place-items-center rounded-[7px]', busy ? 'bg-ok-soft text-ok' : waiting ? 'bg-warn-soft text-warn' : 'bg-tint text-muted')}>
        <Users size={13} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate pr-6 text-[13.5px] font-medium">{t.name}</span>
        <span className="flex items-center gap-1.5 text-[11.5px] text-faint">
          <span className="truncate">{lead ? lead.title : '메인 에이전트 없음'}</span>
          <span>·</span><span className="shrink-0">{list.length}명</span>
          {waiting > 0 && <span className="shrink-0 text-warn">응답 필요 {waiting}</span>}
          {!waiting && busy > 0 && <span className="shrink-0 text-ok">작업 중 {busy}</span>}
        </span>
      </span>
    </button>
    <button title="메뉴" aria-label="팀 메뉴"
      onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onMenu({ id: t.id, x: r.left, y: r.bottom + 4 }); }}
      className={clsx('absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-[7px] text-muted hover:bg-line hover:text-fg',
        menuOpen ? 'opacity-100' : 'opacity-0 focus:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-60')}>
      <MoreHorizontal size={15} />
    </button>
    </div>
  );
}

export function Sidebar({ currentId, currentTeam, onOpen, onOpenTeam, onNew, onSettings }: {
  currentId: string | null; currentTeam: string | null; onOpen: (id: string) => void; onOpenTeam: (id: string) => void;
  onNew: () => void; onSettings: () => void;
}) {
  const sessions = useStore((s) => s.sessions);
  const teams = useStore((s) => s.teams);
  const teamList = useMemo(() => Object.values(teams).sort((a, b) => a.createdAt - b.createdAt), [teams]);
  const newTeam = async () => {
    try { const t = await actions.createTeam({ name: `팀 ${teamList.length + 1}` }); onOpenTeam(t.id); }
    catch (e: any) { toast(e.message, 'error'); }
  };
  const conn = useStore((s) => s.conn);
  const [filter, setFilter] = useState<'all' | AgentKind>('all');
  const [q, setQ] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [teamMenu, setTeamMenu] = useState<MenuAt | null>(null);

  const { pinned, needs, active, recent, archived } = useMemo(() => {
    const all = Object.values(sessions)
      .filter((s) => filter === 'all' || s.agent === filter)
      .filter((s) => !q || (s.title + ' ' + s.cwd).toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const pinned = all.filter((s) => !s.archived && s.pinned);
    const live = all.filter((s) => !s.archived && !s.pinned);
    return {
      pinned,
      needs: live.filter((s) => s.pending > 0 || s.state === 'waiting' || !!s.held?.length),
      active: live.filter((s) => !(s.pending > 0 || s.state === 'waiting' || !!s.held?.length) && (s.state === 'running' || s.state === 'starting')),
      recent: live.filter((s) => !(s.pending > 0 || s.state === 'waiting' || !!s.held?.length) && s.state !== 'running' && s.state !== 'starting'),
      archived: all.filter((s) => s.archived),
    };
  }, [sessions, filter, q]);

  const Section = ({ title, items, accent }: { title: string; items: SessionMeta[]; accent?: string }) =>
    items.length ? (
      <div className="mb-3">
        <div className={clsx('mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em]', accent ?? 'text-faint')}>
          {title} <span className="font-normal opacity-70">{items.length}</span>
        </div>
        <div className="space-y-0.5">{items.map((s) => <Row key={s.id} s={s} active={s.id === currentId} onOpen={onOpen} onMenu={setMenu} menuOpen={menu?.id === s.id} />)}</div>
      </div>
    ) : null;

  return (
    <div className="flex h-full flex-col bg-surface-2">
      <div className="pt-safe px-3 pb-2">
        <div className="flex h-12 items-center justify-between px-1">
          <div className="flex items-center gap-1.5">
            <Logo />
            <ThemeToggle />
          </div>
          <div className="flex items-center gap-1">
            {conn !== 'open' && <span title="서버 연결 끊김 · 재연결 중" className="text-warn"><WifiOff size={15} /></span>}
            <button onClick={onSettings} className="grid size-8 place-items-center rounded-[9px] text-muted hover:bg-tint hover:text-fg" title="설정"><Settings size={17} /></button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <button onClick={onNew}
            className="flex h-10 items-center justify-center gap-1.5 rounded-ctl bg-ink text-[14px] font-medium text-ink-fg transition-colors hover:bg-ink-hover">
            <Plus size={17} /> 새 세션
          </button>
          <button onClick={newTeam}
            className="flex h-10 items-center justify-center gap-1.5 rounded-ctl border border-line-strong bg-surface text-[14px] font-medium transition-colors hover:bg-tint">
            <Users size={16} /> 새 팀
          </button>
        </div>
        <div className="mt-2.5 flex items-center gap-1.5">
          <div className="flex flex-1 items-center gap-1.5 rounded-[9px] border border-line bg-surface px-2.5">
            <Search size={14} className="shrink-0 text-faint" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="검색"
              className="h-8 w-full min-w-0 bg-transparent text-[13px] outline-none placeholder:text-faint" />
          </div>
          <div className="flex rounded-[9px] border border-line bg-surface p-0.5">
            {(['all', 'claude', 'codex'] as const).map((f) => (
              <button key={f} onClick={() => setFilter(f)} title={f}
                className={clsx('grid h-7 min-w-7 place-items-center rounded-[7px] px-1.5 text-[11.5px] font-medium', filter === f ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>
                {f === 'all' ? '전체' : <AgentMark agent={f} size={13} />}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <div className="mb-3">
          <div className="mb-1 flex items-center px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-faint">
            팀 {teamList.length > 0 && <span className="ml-1 font-normal opacity-70">{teamList.length}</span>}
            <button onClick={newTeam} title="새 팀 만들기" className="ml-auto grid size-5 place-items-center rounded-[6px] hover:bg-tint hover:text-fg"><Plus size={13} /></button>
          </div>
          {teamList.length ? (
            <div className="space-y-0.5">{teamList.map((t) => <TeamRow key={t.id} t={t} active={t.id === currentTeam} onOpen={onOpenTeam} onMenu={setTeamMenu} menuOpen={teamMenu?.id === t.id} />)}</div>
          ) : (
            <button onClick={newTeam} className="flex w-full items-center gap-2 rounded-ctl border border-dashed border-line-strong px-2.5 py-2 text-left text-[12.5px] text-faint hover:bg-tint hover:text-fg">
              <Users size={14} /> 팀을 만들어 열린 세션들을 메인·서브로 묶기
            </button>
          )}
        </div>
        <Section title="고정됨" items={pinned} />
        <Section title="응답 필요" items={needs} accent="text-warn" />
        <Section title="작업 중" items={active} accent="text-ok" />
        <Section title="세션" items={recent} />
        {!pinned.length && !needs.length && !active.length && !recent.length && (
          <div className="px-3 py-10 text-center text-[13px] text-faint">{q ? '검색 결과가 없습니다' : '아직 세션이 없습니다'}</div>
        )}
        {archived.length > 0 && (
          <div className="mt-2">
            <button onClick={() => setShowArchived((v) => !v)} className="flex items-center gap-1.5 px-2.5 py-1 text-[12px] text-faint hover:text-fg">
              <Archive size={13} /> 보관됨 {archived.length}
            </button>
            {showArchived && <div className="mt-1 space-y-0.5 opacity-75">{archived.map((s) => <Row key={s.id} s={s} active={s.id === currentId} onOpen={onOpen} onMenu={setMenu} menuOpen={menu?.id === s.id} />)}</div>}
          </div>
        )}
      </div>
      <UsagePanel />
      <AccountBar onSettings={onSettings} />
      <SessionMenu at={menu} onClose={() => setMenu(null)} />
      <TeamMenu at={teamMenu} onClose={() => setTeamMenu(null)} />
    </div>
  );
}
