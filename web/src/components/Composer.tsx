import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowUp, Square, ImagePlus, X, Shield, Cpu, Gauge } from 'lucide-react';
import type { AgentInfo, AgentKind, SessionMeta } from '../../../shared/types';
import { actions, toast, uploadImage } from '../store';
import { useSlash } from './Slash';
import { Select } from './ui';

const isTouch = typeof window !== 'undefined' && matchMedia('(pointer: coarse)').matches;
const drafts = new Map<string, string>();

export function Composer({ session, info }: { session: SessionMeta; info?: AgentInfo }) {
  const [text, setText] = useState(() => drafts.get(session.id) ?? '');
  const [images, setImages] = useState<{ id: string; url: string }[]>([]);
  const [uploading, setUploading] = useState(0);
  const [slashIdx, setSlashIdx] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const running = session.state === 'running' || session.state === 'starting' || session.state === 'waiting';

  useEffect(() => { setText(drafts.get(session.id) ?? ''); setImages([]); }, [session.id]);
  useEffect(() => { drafts.set(session.id, text); }, [session.id, text]);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + 'px';
  }, [text]);

  const slash = useSlash({
    text, setText, url: `/api/sessions/${session.id}/commands`,
    // older server: the names the agent reported
    fallback: () => (session.slashCommands ?? []).map((name) => ({ name })),
    onRun: (cmd) => { actions.send(session.id, cmd); setText(''); drafts.delete(session.id); },
    focus: () => ta.current?.focus(),
  });

  async function addFiles(files: FileList | File[]) {
    for (const f of Array.from(files)) {
      if (!f.type.startsWith('image/')) { toast('이미지 파일만 첨부할 수 있습니다', 'error'); continue; }
      setUploading((n) => n + 1);
      try {
        const id = await uploadImage(f);
        setImages((im) => [...im, { id, url: URL.createObjectURL(f) }]);
      } catch (e: any) { toast(e.message, 'error'); }
      finally { setUploading((n) => n - 1); }
    }
  }

  function submit() {
    const t = text.trim();
    if ((!t && !images.length) || uploading) return;
    actions.send(session.id, t, images.map((i) => i.id));
    setText('');
    setImages([]);
    drafts.delete(session.id);
  }

  const modes = info?.modes ?? [];
  const models = (info?.models ?? []).map((m) => ({ id: m.id, label: m.label, description: m.description }));
  if (session.model && !models.some((m) => m.id === session.model)) models.push({ id: session.model, label: session.model, description: undefined });

  const efforts = effortOptions(info, session.agent, session.model, session.effort);

  return (
    <div className="relative mx-auto w-full max-w-[860px] px-3 pb-3 sm:px-6 sm:pb-5">
      {slash.menu && <div className="absolute bottom-full left-3 right-3 mb-1 sm:left-6 sm:right-6">{slash.menu}</div>}
      <div
        className="rounded-[18px] border border-line bg-surface shadow-soft transition-colors focus-within:border-line-strong"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }}
      >
        {(images.length > 0 || uploading > 0) && (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {images.map((im) => (
              <div key={im.id} className="relative">
                <img src={im.url} className="size-16 rounded-ctl border border-line object-cover" />
                <button onClick={() => setImages((x) => x.filter((y) => y.id !== im.id))}
                  className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full bg-ink text-ink-fg"><X size={12} /></button>
              </div>
            ))}
            {uploading > 0 && <div className="grid size-16 place-items-center rounded-ctl border border-dashed border-line text-[11px] text-faint">업로드…</div>}
          </div>
        )}
        <textarea
          ref={ta}
          value={text}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
            if (files.length) { e.preventDefault(); addFiles(files); }
          }}
          onKeyDown={(e) => {
            if (slash.onKeyDown(e)) return;
            // Korean/Japanese IME: Enter while composing must not send
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229 && !isTouch) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={running ? '작업 중에도 메시지를 보낼 수 있어요 (대기열에 들어갑니다)' : `${session.agent === 'claude' ? 'Claude' : 'Codex'}에게 지시하기…`}
          className="block max-h-[40vh] w-full resize-none bg-transparent px-4 pb-1 pt-3 text-[15px] outline-none placeholder:text-faint"
        />
        <div className="flex items-center gap-1 px-2 pb-2">
          <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
          <button onClick={() => fileRef.current?.click()} title="이미지 첨부"
            className="grid size-8 place-items-center rounded-[9px] text-muted hover:bg-tint hover:text-fg"><ImagePlus size={17} /></button>
          {modes.length > 0 && (
            <Select compact up value={session.mode} options={modes} onChange={(m) => actions.setMode(session.id, m)}
              icon={<Shield size={14} className={clsx(session.mode === 'bypassPermissions' || session.mode === 'full-access' ? 'text-err' : 'text-muted')} />} />
          )}
          {models.length > 0 && (
            <Select compact up value={session.model ?? ''} options={models} onChange={(m) => actions.setModel(session.id, m)}
              icon={<Cpu size={14} className="text-muted" />} className="hidden min-w-0 sm:block" />
          )}
          {efforts.length > 0 && (
            <Select compact up value={session.effort ?? ''} options={efforts} onChange={(e) => actions.setEffort(session.id, e)}
              icon={<Gauge size={14} className="text-muted" />} className="min-w-0" />
          )}
          <div className="flex-1" />
          {running && (
            <button onClick={() => actions.interrupt(session.id)} title="중단 (Esc)"
              className="grid size-9 place-items-center rounded-full border border-line text-fg hover:bg-tint"><Square size={13} fill="currentColor" /></button>
          )}
          <button onClick={submit} disabled={(!text.trim() && !images.length) || uploading > 0} title="보내기"
            className="grid size-9 place-items-center rounded-full bg-ink text-ink-fg transition-opacity hover:bg-ink-hover disabled:opacity-30">
            <ArrowUp size={18} strokeWidth={2.4} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** effort levels of a model (a model may list its own), with the agent's default first; [] when it has none */
export function effortOptions(info: AgentInfo | undefined, agent: AgentKind, model: string | undefined, current: string | undefined) {
  const modelOpt = info?.models.find((m) => m.id === (model ?? ''))
    ?? info?.models.find((m) => agent === 'claude' && !!model && (model.includes(m.id) || m.id.includes(model)) && m.id !== '');
  const noEffort = agent === 'claude' && /haiku-4/i.test(model ?? '');
  const levels = noEffort ? [] : modelOpt?.efforts ?? info?.efforts ?? [];
  const efforts = levels.length
    ? [{ id: '', label: '기본', description: agent === 'claude' ? '설정이나 모델의 기본 노력치' : 'config.toml이나 모델의 기본 노력치' }, ...levels]
    : [];
  if (efforts.length && current && !efforts.some((e) => e.id === current)) efforts.push({ id: current, label: current, description: '이 모델은 이 단계를 지원하지 않을 수 있습니다' });
  return efforts;
}
