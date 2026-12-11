import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import {
  Archive, ArchiveRestore, ChevronRight, Copy, Crown, ExternalLink, FolderOpen, History, Mail, MailOpen, Network,
  Pencil, Pin, PinOff, Square, TerminalSquare, Trash2, UserMinus, Users,
} from 'lucide-react';
import type { SessionMeta } from '../../../shared/types';
import { actions, goSession, goTeam, teamOf, toast, useStore } from '../store';
import { Button, Modal } from './ui';

export interface MenuAt { id: string; x: number; y: number }

interface Item {
  label: string;
  icon?: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  items?: Item[];
  hint?: string;
}
type Entry = Item | '-';

/** the session's right-click menu; the same actions as the session header, plus pin and team */
export function SessionMenu({ at, onClose }: { at: MenuAt | null; onClose: () => void }) {
  const session = useStore((s) => (at ? s.sessions[at.id] : undefined));
  const teams = useStore((s) => s.teams);
  const [renaming, setRenaming] = useState<SessionMeta | null>(null);

  if (!at || !session) return renaming ? <RenameModal s={renaming} onClose={() => setRenaming(null)} /> : null;
  const s = session;
  const t = teamOf(teams, s.id);
  const run = (fn: () => unknown) => () => {
    onClose();
    Promise.resolve().then(fn).catch((e: any) => toast(e?.message ?? String(e), 'error'));
  };
  const copy = (text: string, msg: string) => run(() => navigator.clipboard?.writeText(text).then(() => toast(msg)));
  const busy = s.state === 'running' || s.state === 'starting' || s.state === 'waiting';
  const resumeCmd = s.agentSessionId
    ? s.agent === 'claude' ? `cd ${s.cwd} && claude --resume ${s.agentSessionId}` : `cd ${s.cwd} && codex resume ${s.agentSessionId}`
    : null;

  const freeTeams = Object.values(teams).sort((a, b) => a.createdAt - b.createdAt);
  const teamItems: Item[] = t
    ? [
      { label: `'${t.team.name}' 열기`, icon: <Users size={15} />, onClick: run(() => goTeam(t.team.id)) },
      t.lead
        ? { label: '메인 에이전트에서 내리기', icon: <UserMinus size={15} />, onClick: run(() => actions.updateTeam(t.team.id, { leadId: null })) }
        : { label: '팀에서 빼기', icon: <UserMinus size={15} />, onClick: run(() => actions.removeMember(t.team.id, s.id)) },
    ]
    : [
      ...freeTeams.flatMap((team): Item[] => [
        ...(!team.leadId ? [{
          label: `'${team.name}'의 메인으로`, icon: <Crown size={15} />,
          onClick: run(async () => { await actions.updateTeam(team.id, { leadId: s.id }); goTeam(team.id); }),
        }] : []),
        {
          label: `'${team.name}'에 서브로 추가`, icon: <Network size={15} />,
          onClick: run(async () => {
            await actions.setMember(team.id, s.id, { start: false });
            toast('추가했습니다. 팀 페이지에서 역할과 세부 작업을 적어 주세요');
            goTeam(team.id);
          }),
        },
      ]),
      {
        label: '새 팀 만들고 메인으로', icon: <Users size={15} />,
        onClick: run(async () => { const team = await actions.createTeam({ name: `${s.title} 팀`, leadId: s.id }); goTeam(team.id); }),
      },
    ];

  const entries: Entry[] = [
    { label: '열기', icon: <ExternalLink size={15} />, onClick: run(() => goSession(s.id)) },
    '-',
    s.pinned
      ? { label: '고정 해제', icon: <PinOff size={15} />, onClick: run(() => actions.pin(s.id, false)) }
      : { label: '맨 위에 고정', icon: <Pin size={15} />, onClick: run(() => actions.pin(s.id, true)) },
    { label: '이름 바꾸기', icon: <Pencil size={15} />, onClick: () => { onClose(); setRenaming(s); } },
    s.unread
      ? { label: '읽음으로 표시', icon: <MailOpen size={15} />, onClick: run(() => actions.markRead(s.id)) }
      : { label: '안 읽음으로 표시', icon: <Mail size={15} />, onClick: run(() => actions.markUnread(s.id)) },
    ...(busy ? [{ label: '작업 중단', icon: <Square size={14} />, onClick: run(() => actions.interrupt(s.id)) }] : []),
    '-',
    { label: t ? `팀 · ${t.team.name}` : '팀', icon: <Users size={15} />, items: teamItems },
    '-',
    ...(resumeCmd ? [{ label: '터미널에서 이어가기 (명령 복사)', icon: <TerminalSquare size={15} />, onClick: copy(resumeCmd, '터미널에서 이어가는 명령을 복사했습니다') }] : []),
    ...(s.agentSessionId ? [{ label: '세션 ID 복사', icon: <Copy size={15} />, onClick: copy(s.agentSessionId, '세션 ID를 복사했습니다') }] : []),
    { label: '폴더 경로 복사', icon: <FolderOpen size={15} />, onClick: copy(s.cwd, '폴더 경로를 복사했습니다') },
    ...(s.agentSessionId ? [{
      label: '원본 기록에서 다시 불러오기', icon: <History size={15} />,
      onClick: run(async () => {
        if (!confirm('Claude/Codex 원본 기록에서 대화를 다시 불러올까요? 터미널에서 이어간 내용까지 모두 반영됩니다.')) return;
        await actions.reload(s.id);
        toast('원본 기록에서 다시 불러왔습니다');
      }),
    }] : []),
    '-',
    s.archived
      ? { label: '보관 해제', icon: <ArchiveRestore size={15} />, onClick: run(() => actions.archive(s.id, false)) }
      : { label: '보관하기', icon: <Archive size={15} />, onClick: run(() => actions.archive(s.id, true)) },
    {
      label: '삭제', icon: <Trash2 size={15} />, danger: true,
      onClick: run(async () => {
        if (!confirm(`'${s.title}' 세션을 AgentDeck에서 삭제할까요? (에이전트 쪽 원본 기록은 남습니다)`)) return;
        await actions.remove(s.id);
      }),
    },
  ];

  return <Popup x={at.x} y={at.y} entries={entries} onClose={onClose} />;
}

function Popup({ x, y, entries, onClose, sub }: { x: number; y: number; entries: Entry[]; onClose: () => void; sub?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [open, setOpen] = useState<{ i: number; x: number; y: number } | null>(null);
  const [active, setActive] = useState(-1);
  const items = entries.map((e, i) => ({ e, i })).filter((x): x is { e: Item; i: number } => x.e !== '-' && !x.e.disabled);

  // keep the menu inside the window
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const nx = x + r.width > innerWidth - 8 ? (sub ? x - r.width - 236 : innerWidth - r.width - 8) : x;
    const ny = y + r.height > innerHeight - 8 ? Math.max(8, innerHeight - r.height - 8) : y;
    setPos({ x: Math.max(8, nx), y: ny });
  }, [x, y, sub]);

  useEffect(() => {
    if (sub) return;
    const down = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest?.('[data-ctxmenu]')) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const away = () => onClose();
    document.addEventListener('mousedown', down, true);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', away);
    window.addEventListener('blur', away);
    document.addEventListener('scroll', away, true);
    return () => {
      document.removeEventListener('mousedown', down, true);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', away);
      window.removeEventListener('blur', away);
      document.removeEventListener('scroll', away, true);
    };
  }, [onClose, sub]);

  // arrow keys, Enter, → for the submenu
  useEffect(() => {
    if (sub) return;
    const key = (e: KeyboardEvent) => {
      if (!items.length) return;
      const at = items.findIndex((x) => x.i === active);
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(items[(at + 1) % items.length].i); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(items[(at - 1 + items.length) % items.length].i); }
      else if (e.key === 'Enter' && at >= 0) { e.preventDefault(); items[at].e.onClick?.(); }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });

  // a portal: a fixed menu inside the animated (transformed) parent would be placed relative to it
  return createPortal(
    <div ref={ref} data-ctxmenu role="menu" onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.x, top: pos.y }}
      className="rise fixed z-[70] w-[236px] rounded-card border border-line bg-surface p-1 shadow-card">
      {entries.map((e, i) => e === '-' ? (
        <div key={i} className="mx-2 my-1 border-t border-line" />
      ) : (
        <button key={i} role="menuitem" title={e.label} disabled={e.disabled}
          onMouseEnter={(ev) => {
            setActive(i);
            if (e.items) { const r = ev.currentTarget.getBoundingClientRect(); setOpen({ i, x: r.right + 2, y: r.top - 4 }); }
            else setOpen(null);
          }}
          onClick={(ev) => {
            if (e.items) { const r = ev.currentTarget.getBoundingClientRect(); setOpen({ i, x: r.right + 2, y: r.top - 4 }); return; }
            e.onClick?.();
          }}
          className={clsx('flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-[7px] text-left text-[13.5px] disabled:opacity-40',
            (active === i || open?.i === i) && 'bg-tint', e.danger && 'text-err')}>
          <span className="w-4 shrink-0 opacity-80">{e.icon}</span>
          <span className="min-w-0 flex-1 truncate">{e.label}</span>
          {e.items && <ChevronRight size={14} className="shrink-0 text-faint" />}
        </button>
      ))}
      {open && (entries[open.i] as Item).items && (
        <Popup sub x={open.x} y={open.y} entries={(entries[open.i] as Item).items!} onClose={onClose} />
      )}
    </div>,
    document.body,
  );
}

function RenameModal({ s, onClose }: { s: SessionMeta; onClose: () => void }) {
  const [v, setV] = useState(s.title);
  const save = async () => {
    if (!v.trim()) return;
    try { await actions.rename(s.id, v.trim()); onClose(); } catch (e: any) { toast(e.message, 'error'); }
  };
  return (
    <Modal open onClose={onClose} title="이름 바꾸기">
      <div className="p-5">
        <input autoFocus value={v} onChange={(e) => setV(e.target.value)} onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) save(); }}
          className="h-10 w-full rounded-ctl border border-line bg-surface px-3 text-[14px] outline-none focus:border-line-strong" />
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onClose}>취소</Button>
          <Button variant="ink" onClick={save}>저장</Button>
        </div>
      </div>
    </Modal>
  );
}
