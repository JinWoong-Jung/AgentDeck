import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type ButtonHTMLAttributes, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { Check, ChevronDown, Moon, Sun, X } from 'lucide-react';
import type { AgentKind, SessionMeta } from '../../../shared/types';

export const agentLabel = (a: AgentKind) => (a === 'claude' ? 'Claude Code' : 'Codex');

// Codex mark from @lobehub/icons (MIT); Claude keeps a simple spark.
const CODEX_PATH = 'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z';

export function AgentMark({ agent, size = 16 }: { agent: AgentKind; size?: number }) {
  const gid = 'codex-g' + useId().replace(/:/g, '');
  if (agent === 'claude') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-label="Claude" className="shrink-0 text-claude">
        <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M8 2v12" /><path d="M2 8h12" /><path d="M3.8 3.8l8.4 8.4" /><path d="M12.2 3.8l-8.4 8.4" />
        </g>
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="Codex" className="shrink-0">
      <defs>
        <linearGradient id={gid} gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="0" y2="24">
          <stop stopColor="#B1A7FF" /><stop offset=".5" stopColor="#7A9DFF" /><stop offset="1" stopColor="#3941FF" />
        </linearGradient>
      </defs>
      <path fillRule="evenodd" clipRule="evenodd" d={CODEX_PATH} fill={`url(#${gid})`} />
    </svg>
  );
}

export function AgentChip({ agent }: { agent: AgentKind }) {
  return (
    <span className={clsx('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px] font-medium',
      agent === 'claude' ? 'bg-claude-soft text-claude' : 'bg-codex-soft text-codex')}>
      <AgentMark agent={agent} size={11} />{agentLabel(agent)}
    </span>
  );
}

export function StatusDot({ s, className }: { s: Pick<SessionMeta, 'state' | 'pending' | 'unread'>; className?: string }) {
  const waiting = s.pending > 0 || s.state === 'waiting';
  const color = waiting ? 'bg-warn' : s.state === 'running' || s.state === 'starting' ? 'bg-ok' : s.state === 'error' ? 'bg-err' : s.unread ? 'bg-codex' : 'bg-line-strong';
  const pulse = waiting || s.state === 'running' || s.state === 'starting';
  return <span className={clsx('inline-block size-2 rounded-full shrink-0', color, pulse && 'pulse-dot', className)} />;
}

export function stateText(s: SessionMeta) {
  if (s.pending > 0 || s.state === 'waiting') return '응답 필요';
  if (s.held?.length) return '팀 메시지 보류';
  if (s.state === 'running' || s.state === 'starting') return '작업 중';
  if (s.state === 'error') return '오류';
  if (s.externalAt && Date.now() - s.externalAt < 30_000) return '터미널에서 진행 중';
  return s.unread ? '새 결과' : '대기';
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'ink' | 'ghost' | 'outline' | 'danger' | 'soft'; size?: 'sm' | 'md' | 'icon' };
export function Button({ variant = 'outline', size = 'md', className, ...p }: BtnProps) {
  return (
    <button
      {...p}
      className={clsx(
        'inline-flex items-center justify-center gap-1.5 font-medium transition-colors select-none disabled:opacity-45 whitespace-nowrap',
        size === 'sm' && 'h-8 px-2.5 text-[13px] rounded-[9px]',
        size === 'md' && 'h-10 px-4 text-[14px] rounded-ctl',
        size === 'icon' && 'size-9 rounded-[9px]',
        variant === 'ink' && 'bg-ink text-ink-fg hover:bg-ink-hover',
        variant === 'outline' && 'border border-line bg-surface hover:border-line-strong hover:bg-surface-2',
        variant === 'ghost' && 'text-muted hover:text-fg hover:bg-tint',
        variant === 'soft' && 'bg-tint text-fg hover:bg-line',
        variant === 'danger' && 'bg-err text-white hover:opacity-90',
        className,
      )}
    />
  );
}

/** Close a popover on outside click / Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, close]);
  return ref;
}

/**
 * A menu attached to a button, drawn above everything (in a portal) so no scrolling box clips it.
 * It opens on the preferred side, flips when that side has no room, shrinks to the space there is,
 * and is pushed back inside the window horizontally.
 */
export function Floating({ anchor, open, onClose, children, align = 'left', up, className }: {
  anchor: RefObject<HTMLElement | null>; open: boolean; onClose: () => void; children: ReactNode;
  align?: 'left' | 'right'; up?: boolean; className?: string;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  const place = useCallback(() => {
    const a = anchor.current, m = menu.current;
    if (!a || !m) return;
    const r = a.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.visualViewport?.height ?? window.innerHeight;
    const gap = 6, pad = 8;
    const h = m.scrollHeight + 2, w = m.offsetWidth;
    const below = vh - r.bottom - gap - pad, above = r.top - gap - pad;
    const fitsUp = above >= h, fitsDown = below >= h;
    const goUp = up ? (fitsUp || (!fitsDown && above >= below)) : (!fitsDown && (fitsUp || above > below));
    const space = Math.max(120, goUp ? above : below);
    const shown = Math.min(h, space);
    let left = align === 'right' ? r.right - w : r.left;
    left = Math.max(pad, Math.min(left, vw - w - pad));
    setPos({ top: goUp ? r.top - gap - shown : r.bottom + gap, left, maxHeight: space });
  }, [anchor, align, up]);

  useLayoutEffect(() => { if (open) place(); else setPos(null); }, [open, place, children]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menu.current?.contains(t) || anchor.current?.contains(t)) return;
      onClose();
    };
    // Escape closes only the menu, not the dialog it sits in
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, onClose, place, anchor]);

  if (!open) return null;
  return createPortal(
    // data-menu + stopPropagation: React still bubbles portal events to the owner (cards that drag or open on click)
    <div ref={menu} data-menu onPointerDown={(e) => e.stopPropagation()} style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { top: 0, left: 0, visibility: 'hidden' }}
      className={clsx('fixed z-[70] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-card border border-line bg-surface p-1 shadow-card', pos && 'rise', className)}>
      {children}
    </div>,
    document.body,
  );
}

export interface Option { id: string; label: string; description?: string }

export function Select({ value, options, onChange, label, icon, align = 'left', up, className, compact }: {
  value: string; options: Option[]; onChange: (v: string) => void; label?: string; icon?: ReactNode;
  align?: 'left' | 'right'; up?: boolean; className?: string; compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const cur = options.find((o) => o.id === value);
  return (
    <div className={clsx('relative', className)}>
      <button
        ref={btn}
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={clsx('inline-flex items-center gap-1.5 rounded-[9px] text-[13px] text-muted hover:text-fg hover:bg-tint transition-colors max-w-full',
          compact ? 'h-8 px-2' : 'h-9 px-2.5 border border-line bg-surface', open && 'bg-tint text-fg')}
      >
        {icon}
        {label && <span className="text-faint">{label}</span>}
        <span className="truncate font-medium text-fg">{cur?.label ?? (value || 'Default')}</span>
        <ChevronDown size={14} className={clsx('shrink-0 opacity-60 transition-transform', open && 'rotate-180')} />
      </button>
      <Floating anchor={btn} open={open} onClose={close} align={align} up={up} className="w-max min-w-[230px] sm:max-w-[340px]">
        {options.map((o) => (
          <button key={o.id} type="button" onClick={() => { onChange(o.id); setOpen(false); }}
            className={clsx('flex w-full items-start gap-2 rounded-[9px] px-2.5 py-2 text-left hover:bg-tint', o.id === value && 'bg-tint/60')}>
            <span className="mt-0.5 w-4 shrink-0">{o.id === value && <Check size={15} />}</span>
            <span className="min-w-0">
              <span className="block text-[13.5px] font-medium">{o.label}</span>
              {o.description && <span className="block text-[12px] leading-snug text-muted">{o.description}</span>}
            </span>
          </button>
        ))}
      </Floating>
    </div>
  );
}

/** open modals, newest last: Esc closes only the top one */
const modalStack: object[] = [];

export function Modal({ open, onClose, children, title, wide }: { open: boolean; onClose: () => void; children: ReactNode; title?: string; wide?: boolean }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const me = {};
    modalStack.push(me);
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && modalStack[modalStack.length - 1] === me) close.current(); };
    document.addEventListener('keydown', k);
    return () => { document.removeEventListener('keydown', k); modalStack.splice(modalStack.indexOf(me), 1); };
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/35 backdrop-blur-[2px]" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}
        className={clsx('rise w-full max-h-[92dvh] overflow-y-auto rounded-t-[18px] sm:rounded-card border border-line bg-surface shadow-card pb-safe',
          wide ? 'sm:max-w-[760px]' : 'sm:max-w-[520px]')}>
        {title && (
          <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-surface py-2.5 pl-5 pr-3 font-semibold">
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <button type="button" onClick={onClose} aria-label="닫기" title="닫기 (Esc)"
              className="grid size-8 shrink-0 place-items-center rounded-[9px] text-faint hover:bg-tint hover:text-fg"><X size={18} /></button>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

export function relTime(ms: number) {
  const d = (Date.now() - ms) / 1000;
  if (d < 45) return '방금';
  if (d < 3600) return `${Math.round(d / 60)}분 전`;
  if (d < 86400) return `${Math.round(d / 3600)}시간 전`;
  if (d < 86400 * 7) return `${Math.round(d / 86400)}일 전`;
  return new Date(ms).toLocaleDateString();
}

export function basename(p: string) {
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || '/';
}

export function shortPath(p: string, home?: string) {
  if (home && p.startsWith(home)) return '~' + p.slice(home.length);
  return p;
}

// ---------- light / dark ----------
// The choice is kept in localStorage; the Mac app is also told, so its own windows (launcher) follow.
type ThemeDesk = { setTheme?: (t: 'light' | 'dark') => Promise<void> };
const themeDesk = () => (window as any).agentdeck as ThemeDesk | undefined;

export function applyTheme(t: string) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

export function initTheme() {
  applyTheme(localStorage.getItem('theme') ?? 'system');
}

const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
};

export function ThemeToggle({ className }: { className?: string }) {
  const [dark, setDark] = useState(isDark);
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => setDark(isDark());
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const toggle = () => {
    const next = dark ? 'light' : 'dark';
    localStorage.setItem('theme', next);
    applyTheme(next);
    setDark(next === 'dark');
    themeDesk()?.setTheme?.(next).catch(() => {});
  };
  return (
    <button onClick={toggle} title={dark ? '라이트 모드로' : '다크 모드로'} aria-label="테마 전환"
      className={clsx('grid size-8 place-items-center rounded-[9px] text-muted hover:bg-tint hover:text-fg', className)}>
      {dark ? <Sun size={16} /> : <Moon size={16} />}
    </button>
  );
}
