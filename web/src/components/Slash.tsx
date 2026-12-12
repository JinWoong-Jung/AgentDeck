// The "/" command menu, shared by the session composer and the new-session composer.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import type { SlashCommand } from '../../../shared/types';
import { api } from '../store';

const cache = new Map<string, { at: number; list: SlashCommand[] }>();

/** the commands at `url`, fetched the first time they are wanted */
export function useCommandList(url: string, wanted: boolean, fallback?: () => SlashCommand[]) {
  const [list, setList] = useState<SlashCommand[] | null>(() => cache.get(url)?.list ?? null);
  const [loading, setLoading] = useState(false);
  useEffect(() => { setList(cache.get(url)?.list ?? null); }, [url]);
  useEffect(() => {
    if (!wanted) return;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < 5 * 60_000) return;
    let gone = false;
    setLoading(true);
    api<SlashCommand[]>(url)
      .then((l) => { cache.set(url, { at: Date.now(), list: l }); if (!gone) setList(l); })
      .catch(() => { if (!gone) setList(fallback?.() ?? []); })
      .finally(() => { if (!gone) setLoading(false); });
    return () => { gone = true; };
  }, [wanted, url]); // eslint-disable-line react-hooks/exhaustive-deps
  return { list: list ?? [], loading };
}

/**
 * Menu state for a textarea. `onRun` gets "/name" for a command that needs no arguments;
 * a command with required arguments is filled in for the user to complete.
 */
export function useSlash({ text, setText, url, fallback, onRun, focus }: {
  text: string; setText: (t: string) => void; url: string; fallback?: () => SlashCommand[];
  onRun: (cmd: string) => void; focus: () => void;
}) {
  const typing = text.startsWith('/') && !/\s/.test(text);
  const commands = useCommandList(url, typing, fallback);
  const [idx, setIdx] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => {
    if (!typing) return [];
    const q = text.slice(1).toLowerCase();
    const starts = commands.list.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = commands.list.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
    return [...starts, ...contains].slice(0, 50);
  }, [text, typing, commands.list]);
  useEffect(() => setIdx(0), [text]);
  useEffect(() => { listRef.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' }); }, [idx]);

  function pick(c: SlashCommand, run: boolean) {
    const optional = !c.hint || c.hint.startsWith('[') || /optional/i.test(c.hint);
    if (run && (!c.hint || (optional && text.slice(1) === c.name))) { onRun('/' + c.name); return; }
    setText('/' + c.name + ' ');
    focus();
  }

  /** returns true when the key was used by the menu */
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!items.length) return false;
    if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((i) => (i + 1) % items.length); return true; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((i) => (i - 1 + items.length) % items.length); return true; }
    if (e.key === 'Tab') { e.preventDefault(); pick(items[idx], false); return true; }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); pick(items[idx], true); return true; }
    if (e.key === 'Escape') { e.preventDefault(); setText(''); return true; }
    return false;
  }

  const menu = typing && (items.length > 0 || commands.loading) ? (
    <div ref={listRef} className="max-h-[min(360px,45vh)] overflow-y-auto rounded-card border border-line bg-surface p-1 shadow-card">
      {!items.length && <div className="px-3 py-2 text-[13px] text-faint">명령을 불러오는 중…</div>}
      {items.map((c, i) => (
        <button key={c.name} data-active={i === idx || undefined}
          onMouseEnter={() => setIdx(i)}
          onMouseDown={(e) => { e.preventDefault(); pick(c, true); }}
          className={clsx('flex w-full items-baseline gap-3 rounded-[8px] px-3 py-1.5 text-left', i === idx ? 'bg-tint' : 'hover:bg-tint')}>
          <span className="shrink-0 font-mono text-[13px] text-fg">/{c.name}{c.hint && <span className="ml-1.5 text-faint">{c.hint}</span>}</span>
          {c.description && <span className="min-w-0 truncate text-[12.5px] text-faint">{c.description}</span>}
        </button>
      ))}
    </div>
  ) : null;

  return { menu, onKeyDown };
}
