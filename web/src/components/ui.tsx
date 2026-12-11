import { useEffect, useRef, useState, type ReactNode, type ButtonHTMLAttributes } from 'react';
import clsx from 'clsx';
import { Check, ChevronDown } from 'lucide-react';
import type { AgentKind, SessionMeta } from '../../../shared/types';

export const agentLabel = (a: AgentKind) => (a === 'claude' ? 'Claude Code' : 'Codex');

export function AgentMark({ agent, size = 16 }: { agent: AgentKind; size?: number }) {
  // Simple geometric marks (not the vendors' logos): a spark for Claude, a ring for Codex.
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
    <svg width={size} height={size} viewBox="0 0 16 16" aria-label="Codex" className="shrink-0 text-codex">
      <circle cx="8" cy="8" r="5.2" fill="none" stroke="currentColor" strokeWidth="2.2" />
      <circle cx="8" cy="8" r="1.6" fill="currentColor" />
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

export interface Option { id: string; label: string; description?: string }

export function Select({ value, options, onChange, label, icon, align = 'left', up, className, compact }: {
  value: string; options: Option[]; onChange: (v: string) => void; label?: string; icon?: ReactNode;
  align?: 'left' | 'right'; up?: boolean; className?: string; compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const cur = options.find((o) => o.id === value);
  return (
    <div ref={ref} className={clsx('relative', className)}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={clsx('inline-flex items-center gap-1.5 rounded-[9px] text-[13px] text-muted hover:text-fg hover:bg-tint transition-colors max-w-full',
          compact ? 'h-8 px-2' : 'h-9 px-2.5 border border-line bg-surface')}
      >
        {icon}
        {label && <span className="text-faint">{label}</span>}
        <span className="truncate font-medium text-fg">{cur?.label ?? (value || 'Default')}</span>
        <ChevronDown size={14} className="shrink-0 opacity-60" />
      </button>
      {open && (
        <div className={clsx('absolute z-50 min-w-[230px] max-w-[320px] max-h-[360px] overflow-y-auto rounded-card border border-line bg-surface p-1 shadow-card rise',
          up ? 'bottom-full mb-1.5' : 'top-full mt-1.5', align === 'right' ? 'right-0' : 'left-0')}>
          {options.map((o) => (
            <button key={o.id} type="button" onClick={() => { onChange(o.id); setOpen(false); }}
              className="flex w-full items-start gap-2 rounded-[9px] px-2.5 py-2 text-left hover:bg-tint">
              <span className="mt-0.5 w-4 shrink-0">{o.id === value && <Check size={15} />}</span>
              <span className="min-w-0">
                <span className="block text-[13.5px] font-medium">{o.label}</span>
                {o.description && <span className="block text-[12px] leading-snug text-muted">{o.description}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Modal({ open, onClose, children, title, wide }: { open: boolean; onClose: () => void; children: ReactNode; title?: string; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/35 backdrop-blur-[2px]" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}
        className={clsx('rise w-full max-h-[92dvh] overflow-y-auto rounded-t-[18px] sm:rounded-card border border-line bg-surface shadow-card pb-safe',
          wide ? 'sm:max-w-[760px]' : 'sm:max-w-[520px]')}>
        {title && <div className="sticky top-0 z-10 bg-surface border-b border-line px-5 py-3.5 font-semibold">{title}</div>}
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
