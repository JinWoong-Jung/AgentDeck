import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { FoldVertical, ArrowLeft, ArrowDown, GitCompare, MoreHorizontal, Pencil, Archive, ArchiveRestore, Trash2, TerminalSquare, GitBranch, Network, Crown, History, Maximize2, X } from 'lucide-react';
import { useStore, actions, toast, teamOf, goTeam, goSession, api } from '../store';
import type { HeldMessage, SessionMeta } from '../../../shared/types';
import { Timeline } from './Timeline';
import { Composer } from './Composer';
import { SidePanel } from './SidePanel';
import { AgentMark, agentLabel, basename, Floating, StatusDot, stateText, shortPath } from './ui';

/** embedded: shown in the right pane of a team page, with a close button instead of the full-page chrome */
export function SessionView({ id, onBack, embedded }: { id: string; onBack: () => void; embedded?: boolean }) {
  const session = useStore((s) => s.sessions[id]);
  const data = useStore((s) => s.data[id]);
  const info = useStore((s) => s.agents.find((a) => a.agent === session?.agent));
  const home = useStore((s) => s.home);
  const teams = useStore((s) => s.teams);
  const t = teamOf(teams, id);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const x = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(x); }, []);
  const [panel, setPanel] = useState(() => !embedded && window.innerWidth >= 1280 && localStorage.getItem('panel') === '1');
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  const turnEnds = data?.events.filter((e) => e.kind === 'turn_end').length ?? 0;

  useEffect(() => { if (!embedded && window.innerWidth >= 1280) localStorage.setItem('panel', panel ? '1' : '0'); }, [panel, embedded]);

  // stick to the bottom while new output arrives, unless the user scrolled up
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [data?.events.length, data?.live, session?.state]);
  useEffect(() => { stick.current = true; const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; }, [id, data?.loaded]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !embedded && session && (session.state === 'running' || session.state === 'waiting') && !document.querySelector('[role=dialog]')) {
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
      <div className={clsx('flex h-full min-w-0 flex-1 flex-col', panel && (embedded ? 'hidden' : 'max-lg:hidden'))}>
        {/* header */}
        <header className="pt-safe z-20 border-b border-line bg-bg/85 backdrop-blur-md">
          <div className="flex items-center gap-2 px-3 py-2 sm:px-5">
            {!embedded && <button onClick={onBack} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint md:hidden"><ArrowLeft size={19} /></button>}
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
            <ContextMeter session={session} />
            {t && !embedded && (
              <button onClick={() => goTeam(t.team.id)} title={`${t.team.name} 팀 페이지 열기`}
                className="flex h-8 max-w-[180px] items-center gap-1.5 rounded-[9px] border border-line bg-surface px-2 text-[12.5px] font-medium text-muted hover:bg-tint hover:text-fg">
                {t.lead ? <Crown size={13} className="shrink-0" /> : <Network size={13} className="shrink-0" />}
                <span className="truncate max-sm:hidden">{t.team.name}{t.lead ? ' · 메인' : t.role ? ` · ${t.role}` : ''}</span>
              </button>
            )}
            <button onClick={() => setPanel((p) => !p)} title="변경사항 / 파일"
              className={clsx('grid size-9 place-items-center rounded-[9px] hover:bg-tint', panel ? 'bg-tint text-fg' : 'text-muted')}>
              <GitCompare size={17} />
            </button>
            <div className="relative">
              <button ref={menuBtn} onClick={() => setMenu((m) => !m)} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint"><MoreHorizontal size={18} /></button>
              <Floating anchor={menuBtn} open={menu} onClose={closeMenu} align="right" className="w-[250px]">
                  <MenuItem icon={<Pencil size={15} />} onClick={() => { setMenu(false); setEditing(true); }}>이름 바꾸기</MenuItem>
                  {resumeCmd && (
                    <MenuItem icon={<TerminalSquare size={15} />} onClick={() => { navigator.clipboard?.writeText(resumeCmd); toast('터미널에서 이어가는 명령을 복사했습니다'); setMenu(false); }}>
                      터미널에서 이어가기 (명령 복사)
                    </MenuItem>
                  )}
                  {session.agentSessionId && (
                    <MenuItem icon={<History size={15} />} onClick={() => {
                      setMenu(false);
                      if (confirm('Claude/Codex 원본 기록에서 대화를 다시 불러올까요? 터미널에서 이어간 내용까지 모두 반영됩니다.')) {
                        actions.reload(id).then(() => toast('원본 기록에서 다시 불러왔습니다')).catch((e) => toast(e.message, 'error'));
                      }
                    }}>원본 기록에서 다시 불러오기</MenuItem>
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
              </Floating>
            </div>
            {embedded && (
              <>
                <button onClick={() => goSession(id)} title="전체 화면으로 열기" className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint"><Maximize2 size={16} /></button>
                <button onClick={onBack} title="닫기" className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint"><X size={18} /></button>
              </>
            )}
          </div>
        </header>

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
        {session.externalAt && now - session.externalAt < 60_000 && (
          <div className="mx-auto w-full max-w-[860px] px-4 sm:px-8">
            <div className="flex items-center gap-2 rounded-[10px] bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
              <TerminalSquare size={14} className="shrink-0" />
              방금 터미널 등 AgentDeck 밖에서 이 대화가 진행됐습니다. 그쪽 작업이 끝난 뒤에 보내야 내용이 엇갈리지 않습니다.
            </div>
          </div>
        )}
        {!!session.held?.length && (
          <div className="mx-auto w-full max-w-[860px] space-y-2 px-4 pb-2 sm:px-8">
            {session.held.map((h) => <HeldCard key={h.id} session={session} h={h} />)}
          </div>
        )}
        <div className="pb-safe">
          <Composer session={session} info={info} />
        </div>
      </div>
      {panel && (
        <div className={clsx('h-full w-full', !embedded && 'border-l border-line lg:w-[min(46%,720px)] lg:shrink-0')}>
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

const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));

/** how full the context window is, with a button that compacts the conversation */
function ContextMeter({ session }: { session: SessionMeta }) {
  const u = session.usage;
  const known = !!(u?.contextTokens && u.contextWindow);
  const pct = known ? Math.min(100, Math.round((u!.contextTokens! / u!.contextWindow!) * 100)) : 0;
  const busy = session.state === 'running' || session.state === 'starting' || session.state === 'waiting';
  const r = 6.5, c = 2 * Math.PI * r;
  const color = pct >= 85 ? 'text-err' : pct >= 65 ? 'text-warn' : 'text-muted';
  return (
    <div className="flex h-8 items-center rounded-[9px] border border-line bg-surface text-[12px]">
      <span className="flex items-center gap-1.5 pl-2 pr-1.5 tabular-nums text-muted"
        title={known ? `컨텍스트 ${fmtTok(u!.contextTokens!)} / ${fmtTok(u!.contextWindow!)} 토큰 사용 (${pct}%)` : '컨텍스트 사용량은 첫 응답 뒤에 나옵니다'}>
        <svg width="16" height="16" viewBox="0 0 16 16" className={clsx('-rotate-90', color)}>
          <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity=".2" strokeWidth="2.2" />
          {known && <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeDasharray={`${(pct / 100) * c} ${c}`} />}
        </svg>
        <span className="max-sm:hidden">{known ? `${pct}%` : '—'}</span>
      </span>
      <button disabled={busy} onClick={() => actions.send(session.id, '/compact')}
        title={busy ? '작업이 끝나면 압축할 수 있습니다' : '대화를 요약해 컨텍스트 비우기 (/compact)'}
        className="flex h-full items-center gap-1 border-l border-line px-2 font-medium text-muted hover:bg-tint hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent">
        <FoldVertical size={13} /><span className="max-sm:hidden">압축</span>
      </button>
    </div>
  );
}

/** a message from another agent waiting for the user: taking it makes this long, idle conversation read everything again */
function HeldCard({ session, h }: { session: SessionMeta; h: HeldMessage }) {
  const [busy, setBusy] = useState<'send' | 'drop' | null>(null);
  const go = async (deliver: boolean) => {
    setBusy(deliver ? 'send' : 'drop');
    try { await api(`/api/sessions/${session.id}/held/${h.id}`, { json: { deliver } }); }
    catch (e: any) { toast(e.message, 'error'); setBusy(null); }
  };
  const body = h.text.replace(/^\[[^\]\n]*\]\s*/, '').trim();
  return (
    <div className="rounded-[12px] border border-warn/30 bg-warn-soft px-3.5 py-3">
      <div className="mb-1 flex items-center gap-1.5 text-[12.5px] font-medium text-warn">
        <Network size={13} className="shrink-0" />{h.from.name}이(가) 보낸 메시지를 보류했습니다
      </div>
      <div className="line-clamp-3 whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted">{body}</div>
      <div className="mt-1.5 text-[11.5px] leading-relaxed text-faint">
        이 대화는 {Math.round(h.contextTokens / 1000)}k 토큰이고 한 시간 넘게 쉬어서, 받으면 대화 전체를 처음부터 다시 읽습니다(평소 요청 15~20번 몫).
      </div>
      <div className="mt-2 flex gap-2">
        <button disabled={!!busy} onClick={() => go(true)}
          className="h-8 rounded-[9px] bg-ink px-3 text-[12.5px] font-medium text-ink-fg hover:bg-ink-hover disabled:opacity-50">{busy === 'send' ? '보내는 중…' : '보내기'}</button>
        <button disabled={!!busy} onClick={() => go(false)}
          className="h-8 rounded-[9px] px-3 text-[12.5px] font-medium text-muted hover:bg-tint hover:text-fg disabled:opacity-50">버리기</button>
      </div>
    </div>
  );
}
