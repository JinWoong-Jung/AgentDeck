import { useCallback, useEffect, useState } from 'react';
import clsx from 'clsx';
import { RefreshCw, X, GitBranch, Folder, FileText, ArrowUp, GitCompare, Send } from 'lucide-react';
import type { SessionMeta } from '../../../shared/types';
import { actions, api, toast, useStore } from '../store';
import { FileDiffView, splitGitDiff, type LineNote } from './Diff';

/** review notes per session, kept while the app is open */
const savedNotes = new Map<string, LineNote[]>();

interface GitRes { repo: boolean; branch?: string; top?: string; files: { status: string; path: string }[]; diff: string; error?: string }

export function SidePanel({ session, onClose, refreshKey }: { session: SessionMeta; onClose: () => void; refreshKey: number }) {
  const [tab, setTab] = useState<'changes' | 'files'>('changes');
  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="pt-safe flex items-center gap-1 border-b border-line px-3 py-2">
        {(['changes', 'files'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={clsx('flex items-center gap-1.5 rounded-[9px] px-3 py-1.5 text-[13.5px] font-medium',
              tab === t ? 'bg-tint text-fg' : 'text-muted hover:text-fg')}>
            {t === 'changes' ? <><GitCompare size={14} /> 변경사항</> : <><Folder size={14} /> 파일</>}
          </button>
        ))}
        <div className="flex-1" />
        <button onClick={onClose} className="grid size-8 place-items-center rounded-[9px] text-muted hover:bg-tint hover:text-fg"><X size={17} /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'changes' ? <Changes session={session} refreshKey={refreshKey} /> : <Files root={session.cwd} />}
      </div>
    </div>
  );
}

function Changes({ session, refreshKey }: { session: SessionMeta; refreshKey: number }) {
  const [res, setRes] = useState<GitRes | null>(null);
  const [loading, setLoading] = useState(false);
  const [notes, setNotesState] = useState<LineNote[]>(() => savedNotes.get(session.id) ?? []);
  const [target, setTarget] = useState(session.id);
  const sessions = useStore((s) => s.sessions);
  useEffect(() => { setNotesState(savedNotes.get(session.id) ?? []); setTarget(session.id); }, [session.id]);
  const setNotes = (n: LineNote[]) => { savedNotes.set(session.id, n); setNotesState(n); };
  const onNote = (key: string, note: LineNote | null) =>
    setNotes(note ? [...notes.filter((x) => x.key !== key), note] : notes.filter((x) => x.key !== key));
  const sendNotes = () => {
    const to = sessions[target];
    if (!to || !notes.length) return;
    const here = to.cwd === session.cwd ? '' : ` (폴더: ${session.cwd})`;
    const body = notes.map((n) => `- ${n.path}:${n.label}\n  \`${n.code.slice(0, 160).replace(/`/g, "'")}\`\n  → ${n.text.replace(/\n/g, '\n    ')}`).join('\n');
    actions.send(target, `현재 작업 트리의 변경 사항${here}에 대한 리뷰 메모입니다. 각 줄을 확인하고 반영해 주세요.\n\n${body}`);
    setNotes([]);
    toast(`메모 ${notes.length}개를 ${to.title}에게 보냈습니다`);
  };
  const load = useCallback(async () => {
    setLoading(true);
    try { setRes(await api<GitRes>(`/api/git?session=${session.id}`)); } catch { /* toast elsewhere */ }
    setLoading(false);
  }, [session.id]);
  useEffect(() => { load(); }, [load, refreshKey]);

  if (!res) return <div className="p-6 text-center text-[13px] text-faint">불러오는 중…</div>;
  if (!res.repo) return <div className="p-6 text-center text-[13px] text-faint">git 저장소가 아닙니다.<br />{res.error}</div>;
  const diffs = splitGitDiff(res.diff);
  return (
    <div className="space-y-3 p-3">
      <div className="flex items-center gap-2 text-[13px]">
        <GitBranch size={14} className="text-muted" />
        <span className="font-mono font-medium">{res.branch}</span>
        <span className="text-faint">· 파일 {res.files.length}개 변경</span>
        <div className="flex-1" />
        <button onClick={load} className="grid size-7 place-items-center rounded-[8px] text-muted hover:bg-tint" title="새로고침">
          <RefreshCw size={14} className={clsx(loading && 'animate-spin')} />
        </button>
      </div>
      {res.files.length === 0 && <div className="py-8 text-center text-[13px] text-faint">작업 트리가 깨끗합니다</div>}
      {diffs.length > 0 && !notes.length && <div className="text-[12px] text-faint">줄을 누르면 메모를 남길 수 있고, 모은 메모를 에이전트에게 한 번에 보낼 수 있습니다.</div>}
      {diffs.map((d) => <FileDiffView key={d.path} d={d} defaultOpen={diffs.length <= 6} notes={notes} onNote={onNote} />)}
      {res.files.filter((f) => !diffs.some((d) => d.path === f.path)).map((f) => (
        <div key={f.path} className="flex items-center gap-2 rounded-ctl border border-line px-3 py-1.5 font-mono text-[12.5px]">
          <span className="w-5 text-faint">{f.status.trim()}</span><span className="truncate">{f.path}</span>
        </div>
      ))}
      {notes.length > 0 && (
        <div className="sticky bottom-0 -mx-3 -mb-3 flex items-center gap-2 border-t border-line bg-surface px-3 py-2.5">
          <span className="shrink-0 text-[13px] font-medium">메모 {notes.length}개</span>
          <select value={target} onChange={(e) => setTarget(e.target.value)}
            className="h-8 min-w-0 flex-1 rounded-[8px] border border-line bg-surface px-2 text-[12.5px]">
            {Object.values(sessions).filter((x) => !x.archived).sort((a, b) => b.updatedAt - a.updatedAt).map((x) => (
              <option key={x.id} value={x.id}>{x.id === session.id ? `이 세션 (${x.title})` : `${x.title} · ${x.agent === 'claude' ? 'Claude' : 'Codex'}`}</option>
            ))}
          </select>
          <button onClick={() => setNotes([])} className="shrink-0 rounded-[8px] px-2 py-1.5 text-[12.5px] text-muted hover:bg-tint">비우기</button>
          <button onClick={sendNotes} className="flex shrink-0 items-center gap-1.5 rounded-[8px] bg-ink px-3 py-1.5 text-[12.5px] font-medium text-ink-fg hover:bg-ink-hover">
            <Send size={13} /> 보내기
          </button>
        </div>
      )}
    </div>
  );
}

interface DirRes { path: string; parent: string | null; entries: { name: string; dir: boolean; size?: number }[] }

function Files({ root }: { root: string }) {
  const [dir, setDir] = useState(root);
  const [list, setList] = useState<DirRes | null>(null);
  const [file, setFile] = useState<{ path: string; text: string; binary: boolean; truncated: boolean } | null>(null);
  useEffect(() => { setDir(root); setFile(null); }, [root]);
  useEffect(() => {
    api<DirRes>(`/api/fs/list?files=1&path=${encodeURIComponent(dir)}`).then(setList).catch(() => setList(null));
  }, [dir]);
  if (file) {
    return (
      <div>
        <div className="sticky top-0 flex items-center gap-2 border-b border-line bg-bg px-3 py-2 text-[12.5px]">
          <button onClick={() => setFile(null)} className="rounded-[8px] px-2 py-1 text-muted hover:bg-tint">← 목록</button>
          <span className="truncate font-mono">{file.path.replace(root + '/', '')}</span>
        </div>
        {file.binary ? <div className="p-6 text-center text-[13px] text-faint">바이너리 파일</div> : (
          <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-[1.55]">{file.text}{file.truncated && '\n… (잘림)'}</pre>
        )}
      </div>
    );
  }
  return (
    <div className="p-2">
      <div className="mb-1 flex items-center gap-1 px-1 text-[12px] text-faint">
        {list?.parent && dir !== root && (
          <button onClick={() => setDir(list.parent!)} className="grid size-6 place-items-center rounded-[6px] hover:bg-tint"><ArrowUp size={13} /></button>
        )}
        <span className="truncate font-mono">{dir.replace(root, '.') || '.'}</span>
      </div>
      {list?.entries.map((e) => (
        <button key={e.name}
          onClick={() => e.dir ? setDir(`${dir}/${e.name}`) : api(`/api/fs/read?path=${encodeURIComponent(`${dir}/${e.name}`)}`).then(setFile)}
          className="flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left text-[13px] hover:bg-tint">
          {e.dir ? <Folder size={14} className="shrink-0 text-muted" /> : <FileText size={14} className="shrink-0 text-faint" />}
          <span className="truncate">{e.name}</span>
          {!e.dir && e.size != null && <span className="ml-auto shrink-0 text-[11px] text-faint">{e.size > 1024 ? `${(e.size / 1024).toFixed(0)}KB` : `${e.size}B`}</span>}
        </button>
      ))}
    </div>
  );
}
