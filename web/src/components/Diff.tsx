import { useState } from 'react';
import clsx from 'clsx';
import { ChevronRight, FilePlus2, FileMinus2, FilePen } from 'lucide-react';
import type { FileDiff } from '../../../shared/types';

export function diffStats(diff: string) {
  let add = 0, del = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) add++; else if (l.startsWith('-')) del++;
  }
  return { add, del };
}

export function DiffBody({ diff, maxLines = 400 }: { diff: string; maxLines?: number }) {
  const [all, setAll] = useState(false);
  const lines = diff.split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(l));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const shown = all ? lines : lines.slice(0, maxLines);
  return (
    <div className="overflow-x-auto bg-surface py-1">
      {shown.map((l, i) => (
        <div key={i} className={clsx('diff-line',
          l.startsWith('@@') ? 'diff-hunk' : l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : 'text-muted')}>
          {l || ' '}
        </div>
      ))}
      {lines.length > shown.length && (
        <button className="mx-3 my-1 text-[12px] text-codex hover:underline" onClick={() => setAll(true)}>
          {lines.length - shown.length}줄 더 보기
        </button>
      )}
    </div>
  );
}

export function FileDiffView({ d, defaultOpen = true }: { d: FileDiff; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const s = diffStats(d.diff);
  const Icon = d.kind === 'add' ? FilePlus2 : d.kind === 'delete' ? FileMinus2 : FilePen;
  return (
    <div className="overflow-hidden rounded-ctl border border-line">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 bg-surface-2 px-3 py-1.5 text-left text-[12.5px] hover:bg-tint">
        <ChevronRight size={14} className={clsx('shrink-0 transition-transform text-faint', open && 'rotate-90')} />
        <Icon size={14} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate font-mono">{d.path}</span>
        {s.add > 0 && <span className="font-mono text-ok">+{s.add}</span>}
        {s.del > 0 && <span className="font-mono text-err">−{s.del}</span>}
      </button>
      {open && d.diff && <DiffBody diff={d.diff} />}
    </div>
  );
}

/** Split a multi-file `git diff` into per-file sections. */
export function splitGitDiff(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: FileDiff | null = null;
  for (const line of diff.split('\n')) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      cur = { path: m[2], kind: 'update', diff: '' };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file')) cur.kind = 'add';
    else if (line.startsWith('deleted file')) cur.kind = 'delete';
    cur.diff += line + '\n';
  }
  return out;
}
