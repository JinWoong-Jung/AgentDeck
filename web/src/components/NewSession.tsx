import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { Folder, FolderGit2, ArrowUp, ArrowLeft, History, ChevronRight, Loader2, Eye, EyeOff } from 'lucide-react';
import type { AgentKind, ExistingSession, SessionMeta } from '../../../shared/types';
import { api, useStore, toast, loadAgents } from '../store';
import { AgentMark, Button, Modal, Select, relTime, shortPath, agentLabel } from './ui';
import { effortOptions } from './Composer';
import { useSlash } from './Slash';

interface DirRes { path: string; parent: string | null; git: boolean; entries: { name: string; dir: boolean; git?: boolean }[] }

export function FolderPicker({ open, initial, onPick, onClose }: { open: boolean; initial: string; onPick: (p: string) => void; onClose: () => void }) {
  const [path, setPath] = useState(initial);
  const [res, setRes] = useState<DirRes | null>(null);
  const [err, setErr] = useState('');
  const [hidden, setHidden] = useState(false);
  useEffect(() => { if (open) setPath(initial); }, [open, initial]);
  useEffect(() => {
    if (!open) return;
    setErr('');
    api<DirRes>(`/api/fs/list?path=${encodeURIComponent(path)}${hidden ? '&hidden=1' : ''}`)
      .then((r) => { setRes(r); if (r.path !== path) setPath(r.path); })
      .catch((e) => setErr(e.message));
  }, [path, open, hidden]);
  return (
    <Modal open={open} onClose={onClose} title="작업 폴더 선택">
      <div className="p-3">
        <div className="mb-2 flex items-center gap-1.5">
          <button disabled={!res?.parent} onClick={() => res?.parent && setPath(res.parent)}
            className="grid size-9 shrink-0 place-items-center rounded-[9px] border border-line hover:bg-tint disabled:opacity-40"><ArrowUp size={16} /></button>
          <input value={path} onChange={(e) => setPath(e.target.value)}
            className="h-9 min-w-0 flex-1 rounded-[9px] border border-line bg-bg px-2.5 font-mono text-[13px] outline-none focus:border-line-strong" />
          <button onClick={() => setHidden((h) => !h)} title="숨김 폴더"
            className="grid size-9 shrink-0 place-items-center rounded-[9px] border border-line text-muted hover:bg-tint">{hidden ? <Eye size={15} /> : <EyeOff size={15} />}</button>
        </div>
        {err && <div className="px-1 py-2 text-[13px] text-err">{err}</div>}
        <div className="h-[46dvh] overflow-y-auto rounded-ctl border border-line">
          {res?.entries.map((e) => (
            <button key={e.name} onClick={() => setPath(`${res.path === '/' ? '' : res.path}/${e.name}`)}
              className="flex w-full items-center gap-2.5 border-b border-line/60 px-3 py-2 text-left text-[13.5px] last:border-0 hover:bg-tint">
              {e.git ? <FolderGit2 size={16} className="shrink-0 text-codex" /> : <Folder size={16} className="shrink-0 text-muted" />}
              <span className="truncate">{e.name}</span>
              <ChevronRight size={14} className="ml-auto shrink-0 text-faint" />
            </button>
          ))}
          {res && res.entries.length === 0 && <div className="p-6 text-center text-[13px] text-faint">하위 폴더가 없습니다</div>}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <div className="min-w-0 flex-1 truncate text-[12px] text-faint">{res?.git && '✓ git 저장소'}</div>
          <Button variant="ghost" onClick={onClose}>취소</Button>
          <Button variant="ink" disabled={!res} onClick={() => { onPick(res!.path); onClose(); }}>이 폴더 사용</Button>
        </div>
      </div>
    </Modal>
  );
}

export function NewSession({ onCreated, onBack }: { onCreated: (s: SessionMeta) => void; onBack?: () => void }) {
  const agents = useStore((s) => s.agents);
  const sessions = useStore((s) => s.sessions);
  const home = useStore((s) => s.home);
  const defaultCwd = useStore((s) => s.defaultCwd);
  const defs = useStore((s) => s.prefs.defaults);
  const [agent, setAgent] = useState<AgentKind>(() => defs.agent || (localStorage.getItem('agent') as AgentKind) || 'claude');
  const [cwd, setCwd] = useState(() => defs.cwd || localStorage.getItem('cwd') || defaultCwd);
  const [model, setModel] = useState('');
  const [mode, setMode] = useState('');
  const [effort, setEffort] = useState('');
  const [prompt, setPrompt] = useState('');
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'new' | 'resume'>('new');
  const ta = useRef<HTMLTextAreaElement>(null);
  const info = agents.find((a) => a.agent === agent);

  useEffect(() => { if (!defs.cwd && !localStorage.getItem('cwd') && defaultCwd) setCwd(defaultCwd); }, [defaultCwd]); // eslint-disable-line react-hooks/exhaustive-deps
  // the defaults chosen in settings win over what was used last; they arrive a moment after boot
  const defsKey = JSON.stringify(defs);
  useEffect(() => { if (defs.agent) setAgent(defs.agent); if (defs.cwd) setCwd(defs.cwd); }, [defsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    localStorage.setItem('agent', agent);
    const d = defs[agent] ?? {};
    setModel(d.model ?? localStorage.getItem(`model:${agent}`) ?? '');
    setEffort(d.effort ?? localStorage.getItem(`effort:${agent}`) ?? '');
    setMode(d.mode ?? '');
  }, [agent, defsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!agents.length) loadAgents(); }, [agents.length]);

  const recentDirs = useMemo(() => {
    const seen = new Set<string>();
    return Object.values(sessions).sort((a, b) => b.updatedAt - a.updatedAt).map((s) => s.cwd)
      .filter((d) => (seen.has(d) ? false : (seen.add(d), true))).slice(0, 6);
  }, [sessions]);

  const efforts = effortOptions(info, agent, model || undefined, effort || undefined);
  const slash = useSlash({
    text: prompt, setText: setPrompt,
    url: `/api/commands?agent=${agent}&cwd=${encodeURIComponent(cwd)}`,
    onRun: (cmd) => start(cmd),
    focus: () => ta.current?.focus(),
  });

  async function start(text = prompt) {
    if (!text.trim()) { ta.current?.focus(); return; }
    setBusy(true);
    try {
      localStorage.setItem('cwd', cwd);
      localStorage.setItem(`model:${agent}`, model);
      localStorage.setItem(`effort:${agent}`, effort);
      const s = await api<SessionMeta>('/api/sessions', {
        json: { agent, cwd, model: model || undefined, mode: mode || undefined, effort: (efforts.length && effort) || undefined, prompt: text },
      });
      setPrompt('');
      onCreated(s);
    } catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      {onBack && (
        <div className="pt-safe px-3 py-2 md:hidden">
          <button onClick={onBack} className="grid size-9 place-items-center rounded-[9px] text-muted hover:bg-tint"><ArrowLeft size={19} /></button>
        </div>
      )}
      <div className="mx-auto w-full max-w-[720px] flex-1 px-4 pb-10 pt-6 sm:pt-[9vh]">
        <h1 className="text-[26px] font-semibold tracking-tight sm:text-[30px]">무엇을 맡길까요?</h1>
        <p className="mt-1 text-[14px] text-muted">서버의 폴더를 골라 Claude Code 또는 Codex 세션을 시작합니다.</p>

        {/* agent switch */}
        <div className="mt-6 grid grid-cols-2 gap-2">
          {(['claude', 'codex'] as const).map((a) => {
            const ai = agents.find((x) => x.agent === a);
            return (
              <button key={a} onClick={() => setAgent(a)}
                className={clsx('flex items-center gap-3 rounded-card border px-4 py-3 text-left transition-all',
                  agent === a ? 'border-ink bg-surface shadow-soft' : 'border-line bg-surface/50 hover:border-line-strong')}>
                <AgentMark agent={a} size={20} />
                <span className="min-w-0">
                  <span className="block text-[14.5px] font-semibold">{agentLabel(a)}</span>
                  <span className="block truncate text-[12px] text-faint">
                    {ai ? (ai.available ? (ai.version ? `v${ai.version}` : '사용 가능') : (ai.error ?? '사용 불가')) : '확인 중…'}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="mt-5 flex gap-1 border-b border-line">
          {([['new', '새로 시작'], ['resume', '기존 세션 이어받기']] as const).map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)}
              className={clsx('-mb-px border-b-2 px-3 py-2 text-[13.5px] font-medium', tab === k ? 'border-ink text-fg' : 'border-transparent text-faint hover:text-fg')}>{l}</button>
          ))}
        </div>

        {/* folder */}
        <div className="mt-4">
          <button onClick={() => setPicker(true)}
            className="flex w-full items-center gap-2.5 rounded-ctl border border-line bg-surface px-3.5 py-2.5 text-left hover:border-line-strong">
            <Folder size={16} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate font-mono text-[13.5px]">{shortPath(cwd, home)}</span>
            <span className="text-[12.5px] text-faint">변경</span>
          </button>
          {recentDirs.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {recentDirs.map((d) => (
                <button key={d} onClick={() => setCwd(d)}
                  className={clsx('rounded-full border px-2.5 py-1 font-mono text-[12px]', d === cwd ? 'border-ink bg-tint' : 'border-line text-muted hover:text-fg')}>
                  {shortPath(d, home)}
                </button>
              ))}
            </div>
          )}
        </div>

        {tab === 'new' ? (
          <div className="relative mt-4 rounded-[18px] border border-line bg-surface shadow-soft focus-within:border-line-strong">
            {slash.menu && <div className="absolute left-0 right-0 top-full z-30 mt-1">{slash.menu}</div>}
            <textarea ref={ta} value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} autoFocus={window.innerWidth > 768}
              onKeyDown={(e) => {
                if (slash.onKeyDown(e)) return;
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) start();
              }}
              placeholder={`${agentLabel(agent)}에게 첫 지시를 적어 주세요`}
              className="block w-full resize-none bg-transparent px-4 pt-3.5 text-[15px] outline-none placeholder:text-faint" />
            <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
              {info && (
                <>
                  <Select compact value={mode || info.defaultMode} options={info.modes} onChange={setMode} label="권한" />
                  <Select compact value={model} options={info.models.map((m) => ({ id: m.id, label: m.label, description: m.description }))} onChange={setModel} label="모델" />
                  {efforts.length > 0 && <Select compact value={effort} options={efforts} onChange={setEffort} label="노력" />}
                </>
              )}
              <div className="flex-1" />
              <Button variant="ink" onClick={() => start()} disabled={busy || !prompt.trim() || (info && !info.available)} className="rounded-full">
                {busy ? <Loader2 size={16} className="animate-spin" /> : null} 시작
              </Button>
            </div>
          </div>
        ) : (
          <ResumeList agent={agent} cwd={cwd} onCreated={onCreated} />
        )}
        <FolderPicker open={picker} initial={cwd} onPick={setCwd} onClose={() => setPicker(false)} />
      </div>
    </div>
  );
}

function ResumeList({ agent, cwd, onCreated }: { agent: AgentKind; cwd: string; onCreated: (s: SessionMeta) => void }) {
  const [list, setList] = useState<ExistingSession[] | null>(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    setList(null);
    api<ExistingSession[]>(`/api/existing?agent=${agent}${all ? '' : `&cwd=${encodeURIComponent(cwd)}`}`)
      .then(setList).catch((e) => { toast(e.message, 'error'); setList([]); });
  }, [agent, cwd, all]);
  async function resume(x: ExistingSession) {
    setBusy(x.id);
    try {
      const s = await api<SessionMeta>('/api/sessions', { json: { agent, cwd: x.cwd || cwd, resumeId: x.id, title: x.title.slice(0, 80) } });
      onCreated(s);
    } catch (e: any) { toast(e.message, 'error'); }
    setBusy(null);
  }
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2 text-[12.5px] text-faint">
        <History size={14} /> 터미널(tmux 등)에서 쓰던 {agentLabel(agent)} 세션을 이어받습니다.
        <label className="ml-auto flex items-center gap-1.5"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> 모든 폴더</label>
      </div>
      <div className="overflow-hidden rounded-card border border-line bg-surface">
        {list === null && <div className="p-6 text-center text-[13px] text-faint">불러오는 중…</div>}
        {list?.length === 0 && <div className="p-6 text-center text-[13px] text-faint">이 폴더에서 찾은 세션이 없습니다</div>}
        {list?.map((x) => (
          <button key={x.id} disabled={!!busy} onClick={() => resume(x)}
            className="flex w-full items-center gap-3 border-b border-line/70 px-4 py-2.5 text-left last:border-0 hover:bg-tint">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-medium">{x.title}</span>
              <span className="block truncate font-mono text-[11.5px] text-faint">{x.cwd}{x.gitBranch ? ` · ${x.gitBranch}` : ''}</span>
            </span>
            <span className="shrink-0 text-[12px] text-faint">{relTime(x.updatedAt)}</span>
            {busy === x.id ? <Loader2 size={14} className="animate-spin" /> : <ChevronRight size={14} className="text-faint" />}
          </button>
        ))}
      </div>
    </div>
  );
}
