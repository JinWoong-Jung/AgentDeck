import { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, LogOut, Monitor, Sun, Moon, Send, RefreshCw, Loader2, Download, Laptop } from 'lucide-react';
import clsx from 'clsx';
import type { UpdateStatus, VersionInfo } from '../../../shared/types';
import { api, disablePush, enablePush, loadAgents, pushState, toast, useStore } from '../store';
import { AgentMark, Button, Modal, agentLabel } from './ui';

const newer = (a?: string, b?: string) => {
  if (!a || !b) return false;
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0), pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
};

type DesktopApi = { appVersion?: () => Promise<{ current: string; latest?: string; canUpdate: boolean; note?: string }>; appUpdate?: () => Promise<{ ok: boolean; error?: string }> };

function UpdateRow({ icon, name, v, outdated, busy, onUpdate, extra }: {
  icon: React.ReactNode; name: string; v: VersionInfo; outdated: boolean; busy: boolean; onUpdate: () => void; extra?: string;
}) {
  return (
    <div className="flex items-start gap-3 px-3.5 py-2.5">
      <span className="mt-0.5">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2 text-[13.5px]">
          <span className="font-medium">{name}</span>
          <span className="font-mono text-[12px] text-muted">{v.current}{extra ? ` (${extra})` : ''}</span>
          {outdated ? <span className="text-[12px] font-medium text-warn">→ {v.latest}</span>
            : v.latest ? <span className="text-[12px] text-ok">최신</span> : null}
        </div>
        {(v.source || v.note) && <div className="mt-0.5 text-[11.5px] leading-snug text-faint">{[v.source && `사용 중: ${v.source}`, v.note].filter(Boolean).join(' · ')}</div>}
      </div>
      {v.canUpdate && outdated && (
        <Button size="sm" variant="ink" disabled={busy} onClick={onUpdate}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}업데이트</Button>
      )}
    </div>
  );
}

function UpdateSection({ open }: { open: boolean }) {
  const [st, setSt] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [app, setApp] = useState<{ current: string; latest?: string; canUpdate: boolean; note?: string } | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const restarting = useRef(false);
  const desk = (window as any).agentdeck as DesktopApi | undefined;

  const load = async (refresh = false) => {
    try { setSt(await api<UpdateStatus>(`/api/update${refresh ? '?refresh=1' : ''}`)); }
    catch { if (restarting.current) return; }
  };
  useEffect(() => {
    if (!open) return;
    load();
    desk?.appVersion?.().then(setApp).catch(() => {});
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // follow a running update; after AgentDeck restarts itself, reload the page on the new build
  useEffect(() => {
    if (!st?.running && !restarting.current) return;
    const t = setInterval(async () => {
      try {
        const next = await api<UpdateStatus>('/api/update');
        if (restarting.current && !next.running && next.agentdeck.commit !== st?.agentdeck.commit) { location.reload(); return; }
        setSt(next);
        if (!next.running && !restarting.current) { loadAgents(); }
      } catch { /* server restarting */ }
    }, 1500);
    return () => clearInterval(t);
  }, [st?.running]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(target: 'agentdeck' | 'claude' | 'codex') {
    try {
      await api('/api/update', { json: { target } });
      if (target === 'agentdeck') restarting.current = true;
      setSt((s) => (s ? { ...s, running: target, log: '' } : s));
    } catch (e: any) { toast(e.message, 'error'); }
  }

  if (!st) return <div className="flex items-center gap-2 rounded-ctl border border-line px-3.5 py-3 text-[13px] text-faint"><Loader2 size={14} className="animate-spin" />버전 확인 중…</div>;
  const ad = st.agentdeck;
  return (
    <div>
      <div className="divide-y divide-line rounded-ctl border border-line">
        {app && (
          <UpdateRow icon={<Laptop size={16} className="text-muted" />} name="Mac 앱" v={{ ...app, source: undefined }} outdated={newer(app.latest, app.current)} busy={appBusy}
            onUpdate={async () => {
              setAppBusy(true);
              const r = await desk!.appUpdate!().catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
              if (!r.ok) { toast(r.error || '업데이트하지 못했습니다', 'error'); setAppBusy(false); }
            }} />
        )}
        <UpdateRow icon={<RefreshCw size={16} className="text-muted" />} name="AgentDeck 서버" extra={ad.commit}
          v={{ ...ad, latest: ad.behind ? `${ad.latest} (${ad.behind}개 커밋)` : ad.behind === 0 ? ad.current : undefined }}
          outdated={(ad.behind ?? 0) > 0} busy={st.running === 'agentdeck'} onUpdate={() => run('agentdeck')} />
        <UpdateRow icon={<AgentMark agent="claude" />} name="Claude Code" v={st.claude} outdated={newer(st.claude.latest, st.claude.current)}
          busy={st.running === 'claude'} onUpdate={() => run('claude')} />
        <UpdateRow icon={<AgentMark agent="codex" />} name="Codex" v={st.codex} outdated={newer(st.codex.latest, st.codex.current)}
          busy={st.running === 'codex'} onUpdate={() => run('codex')} />
      </div>
      {(st.running || st.log) && (
        <pre className="mt-2 max-h-[160px] overflow-auto whitespace-pre-wrap rounded-[10px] bg-tint px-3 py-2 font-mono text-[11px] leading-relaxed text-muted">
          {st.log || '시작하는 중…'}{restarting.current && !st.running ? '\n서버가 새 버전으로 다시 켜지면 화면을 새로고침합니다…' : ''}
        </pre>
      )}
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="text-[12px] leading-relaxed text-faint">화면(웹 UI)은 서버에서 받아 오므로, 서버만 업데이트하면 Mac 앱과 브라우저 모두 새 화면이 됩니다.</p>
        <Button size="sm" variant="ghost" disabled={checking} onClick={async () => { setChecking(true); await load(true); setChecking(false); }}>
          <RefreshCw size={13} className={clsx(checking && 'animate-spin')} />확인
        </Button>
      </div>
    </div>
  );
}

export function applyTheme(t: string) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

export function SettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const agents = useStore((s) => s.agents);
  const [push, setPush] = useState<'unsupported' | 'denied' | 'on' | 'off' | null>(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') ?? 'system');
  const [busy, setBusy] = useState(false);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const desktop = !!(window as any).agentdeck?.desktop;

  useEffect(() => { if (open) pushState().then(setPush); }, [open]);
  useEffect(() => { localStorage.setItem('theme', theme); applyTheme(theme); }, [theme]);

  async function togglePush() {
    setBusy(true);
    try {
      if (push === 'on') await disablePush(); else await enablePush();
      setPush(await pushState());
    } catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }

  return (
    <Modal open={open} onClose={onClose} title="설정">
      <div className="space-y-6 p-5">
        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">알림</h3>
          {desktop ? (
            <div className="flex items-center gap-3 rounded-ctl border border-line p-3.5">
              <Bell size={18} className="text-ok" />
              <div className="min-w-0 flex-1 text-[13.5px]">
                <div className="font-medium">승인 요청 · 작업 완료 알림</div>
                <div className="text-[12.5px] text-faint">앱이 켜져 있는 동안 macOS 알림으로 알려 드려요</div>
              </div>
              <Button size="sm" variant="outline" onClick={() => Notification.requestPermission().then((p) => toast(p === 'granted' ? '알림이 허용되었습니다' : '시스템 설정에서 알림을 허용해 주세요'))}>확인</Button>
            </div>
          ) : (
          <div className="rounded-ctl border border-line p-3.5">
            <div className="flex items-center gap-3">
              {push === 'on' ? <Bell size={18} className="text-ok" /> : <BellOff size={18} className="text-faint" />}
              <div className="min-w-0 flex-1 text-[13.5px]">
                <div className="font-medium">승인 요청 · 작업 완료 알림</div>
                <div className="text-[12.5px] text-faint">
                  {push === 'unsupported' ? (window.isSecureContext ? (ios && !standalone ? 'iPhone은 공유 → 홈 화면에 추가 후 앱에서 켜 주세요' : '이 브라우저는 푸시를 지원하지 않습니다') : 'HTTPS(tailscale serve)로 접속해야 합니다')
                    : push === 'denied' ? '브라우저 설정에서 알림이 차단되어 있습니다'
                    : push === 'on' ? '앱을 닫아도 이 기기로 알림이 옵니다' : '꺼짐'}
                </div>
              </div>
              {(push === 'on' || push === 'off') && (
                <Button size="sm" variant={push === 'on' ? 'outline' : 'ink'} disabled={busy} onClick={togglePush}>{push === 'on' ? '끄기' : '켜기'}</Button>
              )}
            </div>
            {push === 'on' && (
              <button onClick={() => api('/api/push/test', { method: 'POST' }).then(() => toast('테스트 알림을 보냈습니다'))}
                className="mt-2 flex items-center gap-1.5 text-[12.5px] text-muted hover:text-fg"><Send size={13} /> 테스트 알림 보내기</button>
            )}
          </div>
          )}
        </section>

        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">테마</h3>
          <div className="grid grid-cols-3 gap-2">
            {([['system', '시스템', Monitor], ['light', '라이트', Sun], ['dark', '다크', Moon]] as const).map(([k, l, I]) => (
              <button key={k} onClick={() => setTheme(k)}
                className={clsx('flex items-center justify-center gap-2 rounded-ctl border py-2 text-[13.5px]', theme === k ? 'border-ink bg-tint font-medium' : 'border-line text-muted hover:text-fg')}>
                <I size={15} /> {l}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">에이전트</h3>
          <div className="divide-y divide-line rounded-ctl border border-line">
            {agents.map((a) => (
              <div key={a.agent} className="flex items-center gap-3 px-3.5 py-2.5 text-[13.5px]">
                <AgentMark agent={a.agent} />
                <span className="font-medium">{agentLabel(a.agent)}</span>
                <span className={clsx('ml-auto text-[12.5px]', a.available ? 'text-ok' : 'text-err')}>
                  {a.available ? `사용 가능${a.version ? ` · v${a.version}` : ''}` : a.error ?? '사용 불가'}
                </span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-faint">
            두 에이전트 모두 서버에 이미 로그인된 계정(<code>~/.claude</code>, <code>~/.codex</code>)과 설정(CLAUDE.md, AGENTS.md, MCP)을 그대로 씁니다.
          </p>
        </section>

        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">업데이트</h3>
          <UpdateSection open={open} />
        </section>

        <div className="flex justify-between">
          <Button variant="ghost" onClick={async () => { await api('/api/logout', { method: 'POST' }); location.reload(); }}>
            <LogOut size={15} /> 이 기기 로그아웃
          </Button>
          <Button variant="ink" onClick={onClose}>닫기</Button>
        </div>
      </div>
    </Modal>
  );
}
