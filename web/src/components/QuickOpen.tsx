import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { Search, Users, Plus } from 'lucide-react';
import { useStore } from '../store';
import { AgentMark, basename, relTime, stateText } from './ui';

type Hit =
  | { kind: 'session'; id: string; title: string; sub: string; agent: 'claude' | 'codex'; at: number }
  | { kind: 'team'; id: string; title: string; sub: string; at: number }
  | { kind: 'new'; id: 'new'; title: string; sub: string; at: number };

/** ⌘K / Ctrl+K: jump to any session or team */
export function QuickOpen({ open, onClose, onSession, onTeam, onNew }: {
  open: boolean; onClose: () => void; onSession: (id: string) => void; onTeam: (id: string) => void; onNew: () => void;
}) {
  const sessions = useStore((s) => s.sessions);
  const teams = useStore((s) => s.teams);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) { setQ(''); setI(0); } }, [open]);

  const hits = useMemo<Hit[]>(() => {
    const all: Hit[] = [
      ...Object.values(teams).map((t): Hit => ({
        kind: 'team', id: t.id, title: t.name, at: t.updatedAt,
        sub: `팀 · ${t.leadId && sessions[t.leadId] ? `메인 ${sessions[t.leadId].title}` : '메인 없음'} · ${t.members.length + (t.leadId ? 1 : 0)}명`,
      })),
      ...Object.values(sessions).filter((s) => !s.archived).map((s): Hit => ({
        kind: 'session', id: s.id, title: s.title, agent: s.agent, at: s.updatedAt,
        sub: `${stateText(s)} · ${basename(s.cwd)} · ${relTime(s.updatedAt)}`,
      })),
    ];
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const found = all
      .filter((h) => words.every((w) => (h.title + ' ' + h.sub).toLowerCase().includes(w)))
      .sort((a, b) => {
        const pa = words.length && a.title.toLowerCase().startsWith(words[0]) ? 1 : 0;
        const pb = words.length && b.title.toLowerCase().startsWith(words[0]) ? 1 : 0;
        return pb - pa || b.at - a.at;
      })
      .slice(0, 40);
    return [...found, { kind: 'new', id: 'new', title: '새 세션', sub: '새 Claude·Codex 세션 시작', at: 0 }];
  }, [q, sessions, teams]);

  useEffect(() => setI(0), [q]);
  useEffect(() => { list.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' }); }, [i]);
  if (!open) return null;

  const pick = (h: Hit) => {
    onClose();
    if (h.kind === 'session') onSession(h.id); else if (h.kind === 'team') onTeam(h.id); else onNew();
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-start justify-center bg-black/30 px-3 pt-[12vh]" onMouseDown={onClose}>
      <div onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="빠른 이동"
        className="rise w-full max-w-[560px] overflow-hidden rounded-card border border-line bg-surface shadow-card">
        <div className="flex items-center gap-2.5 border-b border-line px-4">
          <Search size={16} className="shrink-0 text-faint" />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="세션이나 팀으로 이동…"
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setI((x) => (x + 1) % hits.length); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setI((x) => (x - 1 + hits.length) % hits.length); }
              else if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); if (hits[i]) pick(hits[i]); }
              else if (e.key === 'Escape') onClose();
            }}
            className="h-12 w-full bg-transparent text-[15px] outline-none placeholder:text-faint" />
          <kbd className="shrink-0 rounded-[6px] border border-line px-1.5 py-0.5 text-[11px] text-faint">esc</kbd>
        </div>
        <div ref={list} className="max-h-[50vh] overflow-y-auto p-1.5">
          {hits.map((h, k) => (
            <button key={h.kind + h.id} data-active={k === i || undefined} onMouseEnter={() => setI(k)} onClick={() => pick(h)}
              className={clsx('flex w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left', k === i && 'bg-tint')}>
              <span className="grid size-6 shrink-0 place-items-center">
                {h.kind === 'session' ? <AgentMark agent={h.agent} size={15} /> : h.kind === 'team' ? <Users size={15} className="text-muted" /> : <Plus size={15} className="text-muted" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-medium">{h.title}</span>
                <span className="block truncate text-[12px] text-faint">{h.sub}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
