import { Fragment, useState } from 'react';
import clsx from 'clsx';
import { ChevronRight, FilePlus2, FileMinus2, FilePen, MessageSquarePlus, X } from 'lucide-react';
import type { FileDiff } from '../../../shared/types';

export function diffStats(diff: string) {
  let add = 0, del = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) add++; else if (l.startsWith('-')) del++;
  }
  return { add, del };
}

/** a review note on one line of a diff */
export interface LineNote { path: string; key: string; label: string; code: string; text: string }

/** line numbers for each diff line: the new file's for added/context lines, the old file's for removed ones */
function numberLines(lines: string[]) {
  let o = 0, n = 0;
  return lines.map((l) => {
    const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    if (h) { o = +h[1]; n = +h[2]; return null; }
    if (l.startsWith('+')) return { label: `L${n++}`, side: 'new' as const };
    if (l.startsWith('-')) return { label: `원래 L${o++} (삭제된 줄)`, side: 'old' as const };
    if (l.startsWith('\\')) return null;
    o++; return { label: `L${n++}`, side: 'new' as const };
  });
}

export function DiffBody({ diff, maxLines = 400, path, notes, onNote }: {
  diff: string; maxLines?: number;
  /** pass these to let the user leave notes on lines */
  path?: string; notes?: LineNote[]; onNote?: (key: string, note: LineNote | null) => void;
}) {
  const [all, setAll] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const lines = diff.split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(l));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const nums = numberLines(lines);
  const shown = all ? lines : lines.slice(0, maxLines);
  const canNote = !!onNote && !!path;
  return (
    <div className="overflow-x-auto bg-surface py-1">
      {shown.map((l, i) => {
        const num = nums[i];
        const key = `${path}#${i}`;
        const note = notes?.find((x) => x.key === key);
        return (
          <Fragment key={i}>
            <div className={clsx('diff-line group/line relative',
              l.startsWith('@@') ? 'diff-hunk' : l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : 'text-muted',
              canNote && num && 'cursor-pointer', note && 'ring-1 ring-inset ring-codex/40')}
              onClick={canNote && num ? () => { setEditing(key); setDraft(note?.text ?? ''); } : undefined}>
              {canNote && num && (
                <span className="absolute left-0.5 top-1/2 hidden -translate-y-1/2 text-codex group-hover/line:block"><MessageSquarePlus size={12} /></span>
              )}
              {l || ' '}
            </div>
            {canNote && num && (editing === key ? (
              <div className="border-y border-line bg-surface-2 px-3 py-2" onClick={(e) => e.stopPropagation()}>
                <div className="mb-1 font-sans text-[11.5px] text-faint">{path}:{num.label}</div>
                <textarea autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} rows={2}
                  placeholder="이 줄에 대한 메모 (예: 여기서 None이면 터집니다)"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setEditing(null);
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
                  }}
                  className="block w-full resize-y rounded-[8px] border border-line bg-surface px-2.5 py-1.5 font-sans text-[13px] outline-none focus:border-line-strong" />
                <div className="mt-1.5 flex justify-end gap-1.5 font-sans">
                  {note && <button onClick={() => { onNote!(key, null); setEditing(null); }} className="rounded-[7px] px-2 py-1 text-[12px] text-err hover:bg-tint">지우기</button>}
                  <button onClick={() => setEditing(null)} className="rounded-[7px] px-2 py-1 text-[12px] text-muted hover:bg-tint">취소</button>
                  <button onClick={save} className="rounded-[7px] bg-ink px-2.5 py-1 text-[12px] text-ink-fg">메모 저장</button>
                </div>
              </div>
            ) : note ? (
              <div className="flex items-start gap-2 border-y border-line bg-surface-2 px-3 py-1.5 font-sans text-[12.5px]" onClick={() => { setEditing(key); setDraft(note.text); }}>
                <MessageSquarePlus size={13} className="mt-0.5 shrink-0 text-codex" />
                <span className="min-w-0 flex-1 whitespace-pre-wrap">{note.text}</span>
                <button onClick={(e) => { e.stopPropagation(); onNote!(key, null); }} className="text-faint hover:text-fg"><X size={13} /></button>
              </div>
            ) : null)}
          </Fragment>
        );
        function save() {
          if (!draft.trim()) { onNote!(key, null); setEditing(null); return; }
          onNote!(key, { path: path!, key, label: num!.label, code: l, text: draft.trim() });
          setEditing(null);
        }
      })}
      {lines.length > shown.length && (
        <button className="mx-3 my-1 text-[12px] text-codex hover:underline" onClick={() => setAll(true)}>
          {lines.length - shown.length}줄 더 보기
        </button>
      )}
    </div>
  );
}

export function FileDiffView({ d, defaultOpen = true, notes, onNote }: {
  d: FileDiff; defaultOpen?: boolean; notes?: LineNote[]; onNote?: (key: string, note: LineNote | null) => void;
}) {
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
      {open && d.diff && <DiffBody diff={d.diff} path={d.path} notes={notes} onNote={onNote} />}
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
