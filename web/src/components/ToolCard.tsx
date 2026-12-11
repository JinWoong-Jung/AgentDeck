import { useEffect, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  Terminal, FilePen, FileText, Search, Globe, Bot, Plug, Wrench, Check, X, Loader2, ChevronRight,
} from 'lucide-react';
import type { EventBody, ToolKind } from '../../../shared/types';
import { FileDiffView, diffStats } from './Diff';
import { Markdown } from './Markdown';

type Start = Extract<EventBody, { kind: 'tool_start' }>;
type End = Extract<EventBody, { kind: 'tool_end' }>;

export interface ToolBlock {
  type: 'tool';
  start: Start;
  end?: End;
  liveOut?: string;
  children: ChildBlock[];
}
export type ChildBlock = ToolBlock | { type: 'text'; id: string; text: string };

export const toolIcon: Record<ToolKind, typeof Terminal> = {
  bash: Terminal, edit: FilePen, read: FileText, search: Search, web: Globe, task: Bot, mcp: Plug, other: Wrench,
};

const prettyName = (s: Start) => {
  if (s.tool === 'mcp') return s.name.replace(/^mcp__/, '').replace(/__/g, ' · ');
  if (s.name === 'shell') return 'Shell';
  if (s.name === 'apply_patch') return 'Edit';
  return s.name;
};

function fmtDur(ms?: number | null) {
  if (ms == null) return '';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

function Output({ text, live }: { text: string; live?: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => { if (live && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [text, live]);
  return (
    <pre ref={ref} className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words bg-[var(--code-bg)] px-3 py-2 font-mono text-[12px] leading-[1.5] text-[var(--code-fg)]">
      {text || ' '}
    </pre>
  );
}

export function ToolCard({ b, nested }: { b: ToolBlock; nested?: boolean }) {
  const { start, end } = b;
  const running = !end;
  const diffs = end?.diffs?.length ? end.diffs : start.diffs;
  const diffLines = diffs?.reduce((n, d) => n + d.diff.split('\n').length, 0) ?? 0;
  const [open, setOpen] = useState<boolean>(() => (start.tool === 'edit' && !!diffs?.length && diffLines <= 80) || (start.tool === 'task' && running));
  const Icon = toolIcon[start.tool] ?? Wrench;
  const output = end?.output ?? b.liveOut;
  const stats = diffs?.length ? diffs.reduce((a, d) => { const s = diffStats(d.diff); return { add: a.add + s.add, del: a.del + s.del }; }, { add: 0, del: 0 }) : null;

  let body: ReactNode = null;
  if (open) {
    const parts: ReactNode[] = [];
    if (start.tool === 'bash') {
      const cmd = (start.input as any)?.command ?? start.title;
      parts.push(<pre key="cmd" className="whitespace-pre-wrap break-words border-b border-line bg-surface-2 px-3 py-2 font-mono text-[12px]"><span className="select-none text-faint">$ </span>{cmd}</pre>);
      if (output != null) parts.push(<Output key="out" text={output} live={running} />);
      if (end?.exitCode != null && end.exitCode !== 0) parts.push(<div key="ec" className="px-3 py-1 text-[12px] text-err">exit code {end.exitCode}</div>);
    } else if (diffs?.length) {
      parts.push(<div key="d" className="space-y-2 p-2">{diffs.map((d, i) => <FileDiffView key={i} d={d} />)}</div>);
      if (end && !end.ok && end.output) parts.push(<Output key="o" text={end.output} />);
    } else if (start.tool === 'task') {
      const prompt = (start.input as any)?.prompt;
      if (prompt) parts.push(<div key="p" className="border-b border-line px-3 py-2 text-[13px] text-muted"><Markdown text={String(prompt)} /></div>);
      if (b.children.length) {
        parts.push(
          <div key="c" className="space-y-1.5 p-2">
            {b.children.map((c, i) => c.type === 'tool'
              ? <ToolCard key={c.start.itemId} b={c} nested />
              : <div key={c.id + i} className="px-1 text-[13px] text-muted"><Markdown text={c.text} /></div>)}
          </div>,
        );
      }
      if (output) parts.push(<div key="r" className="border-t border-line px-3 py-2 text-[13px]"><Markdown text={output} /></div>);
    } else {
      const input = start.input;
      const showInput = input && typeof input === 'object' && Object.keys(input as object).length > 0;
      if (showInput) parts.push(<pre key="i" className="max-h-[200px] overflow-auto whitespace-pre-wrap break-words border-b border-line bg-surface-2 px-3 py-2 font-mono text-[12px]">{JSON.stringify(input, null, 2)}</pre>);
      if (output != null && output !== '') parts.push(<Output key="o" text={output} live={running} />);
    }
    body = parts.length ? <div className="border-t border-line">{parts}</div> : null;
  }

  return (
    <div className={clsx('overflow-hidden rounded-ctl border bg-surface', end && !end.ok ? 'border-err/40' : 'border-line', nested && 'text-[13px]')}>
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-surface-2">
        <Icon size={15} className="shrink-0 text-muted" />
        <span className="shrink-0 text-[13px] font-medium">{prettyName(start)}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-muted">{start.title}</span>
        {stats && (stats.add > 0 || stats.del > 0) && (
          <span className="shrink-0 font-mono text-[12px]"><span className="text-ok">+{stats.add}</span> <span className="text-err">−{stats.del}</span></span>
        )}
        {end?.durationMs != null && <span className="hidden shrink-0 text-[11.5px] text-faint sm:inline">{fmtDur(end.durationMs)}</span>}
        {running ? <Loader2 size={14} className="shrink-0 animate-spin text-muted" />
          : end!.ok ? <Check size={14} className="shrink-0 text-ok" /> : <X size={14} className="shrink-0 text-err" />}
        <ChevronRight size={14} className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-90')} />
      </button>
      {body}
    </div>
  );
}

const kindLabel: Record<ToolKind, string> = { bash: '명령', edit: '편집', read: '읽기', search: '검색', web: '웹', task: '서브에이전트', mcp: 'MCP', other: '도구' };

/** Several consecutive finished tool calls fold into one line, like a terminal transcript would. */
export function ToolGroup({ blocks }: { blocks: ToolBlock[] }) {
  const running = blocks.some((b) => !b.end);
  const failed = blocks.filter((b) => b.end && !b.end.ok).length;
  const [open, setOpen] = useState(false);
  if (open || running) {
    return (
      <div className="space-y-1.5">
        {!running && (
          <button onClick={() => setOpen(false)} className="text-[12px] text-faint hover:text-fg">접기</button>
        )}
        {blocks.map((b) => <ToolCard key={b.start.itemId} b={b} />)}
      </div>
    );
  }
  const counts = new Map<ToolKind, number>();
  for (const b of blocks) counts.set(b.start.tool, (counts.get(b.start.tool) ?? 0) + 1);
  const summary = [...counts].map(([k, n]) => `${kindLabel[k]} ${n}`).join(' · ');
  return (
    <button onClick={() => setOpen(true)}
      className="flex w-full items-center gap-2 rounded-ctl border border-dashed border-line px-3 py-2 text-left text-[13px] text-muted hover:border-line-strong hover:text-fg">
      <Wrench size={14} className="shrink-0" />
      <span className="font-medium text-fg">도구 {blocks.length}개 사용</span>
      <span className="min-w-0 flex-1 truncate">{summary}</span>
      {failed > 0 && <span className="text-err">실패 {failed}</span>}
      <ChevronRight size={14} className="shrink-0 text-faint" />
    </button>
  );
}
