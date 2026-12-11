import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowLeft, ArrowDown, GitCompare, MoreHorizontal, Pencil, Archive, ArchiveRestore, Trash2, TerminalSquare, GitBranch, Network, MessageSquare } from 'lucide-react';
import { useStore, actions, toast } from '../store';
import { Timeline } from './Timeline';
import { Composer } from './Composer';
import { SidePanel } from './SidePanel';
import { TeamView } from './TeamView';
import { AgentMark, agentLabel, basename, useDismiss, StatusDot, stateText, shortPath } from './ui';

export function SessionView({ id, onBack }: { id: string; onBack: () => void }) {
  const session = useStore((s) => s.sessions[id]);
  const data = useStore((s) => s.data[id]);
  const info = useStore((s) => s.agents.find((a) => a.agent === session?.agent));
  const home = useStore((s) => s.home);
  const lead = useStore((s) => { const me = s.sessions[id]; return me?.parentId ? s.sessions[me.parentId] ?? me : me; });
  const leadInfo = useStore((s) => s.agents.find((a) => a.agent === lead?.agent));
  const teamSize = useStore((s) => (lead ? Object.values(s.sessions).filter((x) => x.parentId === lead.id && !x.archived).length : 0));
  const [view, setView] = useState<'chat' | 'team'>(() => (sessionStorage.getItem(`view:${id}`) as 'team') ?? 'chat');
  useEffect(() => { sessionStorage.setItem(`view:${id}`, view); }, [id, view]);
  const [panel, setPanel] = useState(() => window.innerWidth >= 1280 && localStorage.getItem('panel') === '1');
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const menuRef = useDismiss(menu, () => setMenu(false));
  const turnEnds = data?.events.filter((e) => e.kind === 'turn_end').length ?? 0;

  useEffect(() => { if (window.innerWidth >= 1280) localStorage.setItem('panel', panel ? '1' : '0'); }, [panel]);

  // stick to the bottom while new output arrives, unless the user scrolled up
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [data?.events.length, data?.live, session?.state]);
  useEffect(() => { stick.current = true; const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; }, [id, data?.loaded]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && session && (session.state === 'running' || session.state === 'waiting') && !document.querySelector('[role=dialog]')) {
        actions.interrupt(session.id);
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [session]);

  useEffect(() => { if (session?.unread && document.visibilityState === 'visible') actions.markRead(id); }, [session?.unread, id]);

  if (!session) return <div className="grid h-full place-items-center text-faint">세션을 찾을 수 없습니다</div>;

  const resumeCmd = session.agentSessionId
    ? session.agent === 'claude' ? `cd ${session.cwd} && claude --resume ${session.agentSessionId}` : `cd ${session.cwd} && codex resume ${session.agentSessionId}`
    : null;

  return (
    <div className="flex h-full min-w-0">
      <div className={clsx('flex h-full min-w-0 flex-1 flex-col', panel && 'max-lg:hidden')}>
        {/* header */}
        <header className="pt-safe z-20 border-b border-line bg-bg/85 backdrop-blur-md">
          <div className="flex items-center gap-2 px-3 py-2 sm:px-5">
            <button onClick={onBack} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint md:hidden"><ArrowLeft size={19} /></button>
            <AgentMark agent={session.agent} size={17} />
            <div className="min-w-0 flex-1">
              {editing ? (
                <input autoFocus defaultValue={session.title}
                  onBlur={(e) => { setEditing(false); if (e.target.value.trim() && e.target.value !== session.title) actions.rename(id, e.target.value); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditing(false); }}
                  className="w-full rounded-[7px] border border-line bg-surface px-2 py-0.5 text-[15px] font-semibold outline-none" />
              ) : (
                <div className="truncate text-[15px] font-semibold" onDoubleClick={() => setEditing(true)}>{session.title}</div>
              )}
              <div className="flex items-center gap-1.5 truncate text-[12px] text-faint">
                <StatusDot s={session} className="size-1.5" />
                <span>{stateText(session)}</span>
                <span>·</span>
                <span className="truncate font-mono" title={session.cwd}>{shortPath(session.cwd, home)}</span>
                {session.gitBranch && <><GitBranch size={11} className="shrink-0" /><span className="truncate font-mono">{session.gitBranch}</span></>}
              </div>
            </div>
            {session.usage?.contextTokens && session.usage.contextWindow ? (
              <div className="hidden text-[11.5px] text-faint sm:block" title="컨텍스트 사용량">
                {Math.round((session.usage.contextTokens / session.usage.contextWindow) * 100)}% ctx
              </div>
            ) : null}
            <div className="flex rounded-[10px] border border-line bg-surface p-0.5">
              <button onClick={() => setView('chat')} title="대화"
                className={clsx('flex h-7 items-center gap-1.5 rounded-[8px] px-2 text-[12.5px] font-medium', view === 'chat' ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>
                <MessageSquare size={14} /><span className="max-sm:hidden">대화</span>
              </button>
              <button onClick={() => setView('team')} title="팀"
                className={clsx('flex h-7 items-center gap-1.5 rounded-[8px] px-2 text-[12.5px] font-medium', view === 'team' ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>
                <Network size={14} /><span className="max-sm:hidden">팀</span>
                {teamSize > 0 && <span className="rounded-full bg-ink px-1.5 text-[10.5px] leading-[16px] text-ink-fg">{teamSize + 1}</span>}
              </button>
            </div>
            <button onClick={() => setPanel((p) => !p)} title="변경사항 / 파일"
              className={clsx('grid size-9 place-items-center rounded-[9px] hover:bg-tint', panel ? 'bg-tint text-fg' : 'text-muted')}>
              <GitCompare size={17} />
            </button>
            <div ref={menuRef} className="relative">
              <button onClick={() => setMenu((m) => !m)} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint"><MoreHorizontal size={18} /></button>
              {menu && (
                <div className="rise absolute right-0 top-full z-50 mt-1 w-[250px] rounded-card border border-line bg-surface p-1 shadow-card">
                  <MenuItem icon={<Pencil size={15} />} onClick={() => { setMenu(false); setEditing(true); }}>이름 바꾸기</MenuItem>
                  {resumeCmd && (
                    <MenuItem icon={<TerminalSquare size={15} />} onClick={() => { navigator.clipboard?.writeText(resumeCmd); toast('터미널에서 이어가는 명령을 복사했습니다'); setMenu(false); }}>
                      터미널에서 이어가기 (명령 복사)
                    </MenuItem>
                  )}
                  <MenuItem icon={session.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                    onClick={() => { actions.archive(id, !session.archived); setMenu(false); if (!session.archived) onBack(); }}>
                    {session.archived ? '보관 해제' : '보관하기'}
                  </MenuItem>
                  <MenuItem danger icon={<Trash2 size={15} />} onClick={() => {
                    setMenu(false);
                    if (confirm('이 세션 기록을 AgentDeck에서 삭제할까요? (에이전트 쪽 원본 기록은 남습니다)')) { actions.remove(id); onBack(); }
                  }}>삭제</MenuItem>
                  <div className="mx-2 mt-1 border-t border-line px-1 pb-1 pt-2 text-[11px] leading-relaxed text-faint">
                    {agentLabel(session.agent)} · {session.model || 'default model'}<br />
                    <span className="font-mono">{session.agentSessionId?.slice(0, 18) ?? '아직 시작 전'}</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {view === 'team' && lead ? (
          <>
            <div className="min-h-0 flex-1"><TeamView lead={lead} current={id} /></div>
            <div className="pb-safe border-t border-line bg-bg">
              <div className="mx-auto max-w-[860px] truncate px-5 pt-2.5 text-[12px] text-faint">
                <span className="mr-1 inline-block align-[-1px]"><AgentMark agent={lead.agent} size={12} /></span>
                리더 <b className="font-semibold text-muted">{lead.title}</b>에게 지시<span className="max-sm:hidden"> · {lead.agent === 'claude' ? '리더가 팀원에게 일을 나눠 맡깁니다' : 'Codex 리더는 자동 위임을 못 하니, 각 카드의 "지시"로 직접 맡기세요'}</span>
              </div>
              <Composer session={lead} info={leadInfo} />
            </div>
          </>
        ) : (<>
        {/* timeline */}
        <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto"
          onScroll={(e) => {
            const el = e.currentTarget;
            const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            stick.current = bottom;
            if (bottom !== atBottom) setAtBottom(bottom);
          }}>
          <div className="mx-auto w-full max-w-[860px] px-4 py-6 sm:px-8">
            {!data?.loaded ? <div className="py-10 text-center text-[13px] text-faint">불러오는 중…</div>
              : data.events.length === 0 && session.state === 'idle'
                ? <EmptyHint name={basename(session.cwd)} agent={agentLabel(session.agent)} />
                : <Timeline session={session} events={data.events} live={data.live} />}
          </div>
        </div>
        {!atBottom && (
          <div className="relative">
            <button onClick={() => { const el = scroller.current; if (el) { el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); } }}
              className="absolute -top-12 left-1/2 z-10 grid size-9 -translate-x-1/2 place-items-center rounded-full border border-line bg-surface shadow-soft">
              <ArrowDown size={16} />
            </button>
          </div>
        )}
        <div className="pb-safe">
          <Composer session={session} info={info} />
        </div>
        </>)}
      </div>
      {panel && (
        <div className="h-full w-full border-l border-line lg:w-[min(46%,720px)] lg:shrink-0">
          <SidePanel session={session} onClose={() => setPanel(false)} refreshKey={turnEnds} />
        </div>
      )}
    </div>
  );
}

function MenuItem({ icon, children, onClick, danger }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button onClick={onClick} className={clsx('flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-left text-[13.5px] hover:bg-tint', danger && 'text-err')}>
      <span className="shrink-0 opacity-80">{icon}</span>{children}
    </button>
  );
}

function EmptyHint({ name, agent }: { name: string; agent: string }) {
  return (
    <div className="py-16 text-center">
      <div className="text-[15px] font-medium">{agent} · {name}</div>
      <div className="mt-1 text-[13px] text-faint">아래에 첫 지시를 입력하세요</div>
    </div>
  );
}
