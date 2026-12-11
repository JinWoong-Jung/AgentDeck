import { useEffect, useState, useCallback } from 'react';
import clsx from 'clsx';
import { KeyRound, Loader2 } from 'lucide-react';
import { boot, login, openSession, useStore, registerSW, startUsagePolling } from './store';
import { Sidebar, Logo } from './components/Sidebar';
import { SessionView } from './components/SessionView';
import { TeamPage } from './components/TeamView';
import { NewSession } from './components/NewSession';
import { SettingsModal, applyTheme } from './components/Settings';
import { Button } from './components/ui';
import { QuickOpen } from './components/QuickOpen';

type Route = { kind: 's' | 't'; id: string } | null;
function route(): Route {
  const m = location.pathname.match(/^\/([st])\/([\w-]+)/);
  return m ? { kind: m[1] as 's' | 't', id: m[2] } : null;
}

export default function App() {
  const authed = useStore((s) => s.authed);
  const toast = useStore((s) => s.toast);
  const sessions = useStore((s) => s.sessions);
  const [r, setR] = useState<Route>(route);
  const id = r?.kind === 's' ? r.id : null;
  const teamId = r?.kind === 't' ? r.id : null;
  const [mobileNew, setMobileNew] = useState(false);
  const [settings, setSettings] = useState(false);
  const [quick, setQuick] = useState(false);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); setQuick((v) => !v); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  useEffect(() => { applyTheme(localStorage.getItem('theme') ?? 'system'); boot(); registerSW(); }, []);
  useEffect(() => {
    const onPop = () => setR(route());
    window.addEventListener('popstate', onPop);
    // notification click from the service worker
    navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.open) go(e.data.open); });
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => { if (authed) openSession(id); }, [id, authed]);
  useEffect(() => { if (authed) startUsagePolling(); }, [authed]);

  // tab title shows how many sessions need an answer
  useEffect(() => {
    const n = Object.values(sessions).filter((s) => !s.archived && (s.pending > 0 || s.state === 'waiting')).length;
    document.title = n ? `(${n}) AgentDeck` : 'AgentDeck';
    (navigator as any).setAppBadge?.(n || undefined)?.catch?.(() => {});
  }, [sessions]);

  const nav = useCallback((next: Route) => {
    const path = next ? `/${next.kind}/${next.id}` : '/';
    if (location.pathname !== path) history.pushState(null, '', path);
    setR(next);
    setMobileNew(false);
  }, []);
  const go = useCallback((sid: string | null) => nav(sid ? { kind: 's', id: sid } : null), [nav]);

  if (authed === null) return <div className="grid h-full place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  if (!authed) return <Login />;

  const showMain = !!r || mobileNew;
  return (
    <div className="flex h-full overflow-hidden">
      <aside className={clsx('h-full w-full shrink-0 border-r border-line md:w-[300px]', showMain && 'max-md:hidden')}>
        <Sidebar currentId={id} currentTeam={teamId} onOpen={go} onOpenTeam={(t) => nav({ kind: 't', id: t })}
          onNew={() => { go(null); setMobileNew(true); }} onSettings={() => setSettings(true)} />
      </aside>
      <main className={clsx('h-full min-w-0 flex-1', !showMain && 'max-md:hidden')}>
        {teamId ? <TeamPage key={teamId} id={teamId} onBack={() => go(null)} />
          : id ? <SessionView key={id} id={id} onBack={() => go(null)} />
          : <NewSession onCreated={(s) => go(s.id)} onBack={() => setMobileNew(false)} />}
      </main>
      <SettingsModal open={settings} onClose={() => setSettings(false)} />
      <QuickOpen open={quick} onClose={() => setQuick(false)} onSession={(s) => go(s)} onTeam={(t) => nav({ kind: 't', id: t })}
        onNew={() => { go(null); setMobileNew(true); }} />
      {toast && (
        <div className={clsx('rise fixed bottom-24 left-1/2 z-[70] max-w-[90vw] -translate-x-1/2 rounded-ctl px-4 py-2.5 text-[13.5px] shadow-card',
          toast.kind === 'error' ? 'bg-err text-white' : 'bg-ink text-ink-fg')}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

function Login() {
  const [token, setToken] = useState('');
  const [err, setErr] = useState(new URLSearchParams(location.search).get('login') === 'failed' ? '링크의 토큰이 올바르지 않습니다' : '');
  const [busy, setBusy] = useState(false);
  const app = (window as any).agentdeck as { reconnect?: () => Promise<{ ok: boolean; error?: string }> } | undefined;

  // inside the Mac app the app itself knows the token (it reads it over SSH): sign in again on its own
  async function reconnect() {
    if (!app?.reconnect) return;
    setBusy(true); setErr('');
    sessionStorage.setItem('reauth-at', String(Date.now()));
    const r = await app.reconnect().catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (!r.ok) { setErr(r.error || '다시 연결하지 못했습니다'); setBusy(false); }
  }
  useEffect(() => {
    const last = Number(sessionStorage.getItem('reauth-at') || 0);
    if (app?.reconnect && Date.now() - last > 15000) reconnect();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (app?.reconnect) {
    return (
      <div className="grid h-full place-items-center px-5">
        <div className="w-full max-w-[380px]">
          <Logo />
          <h1 className="mt-6 text-[22px] font-semibold tracking-tight">서버에 다시 연결</h1>
          <p className="mt-1 text-[13.5px] text-muted">로그인이 만료되었습니다. 앱이 서버에서 새 토큰을 받아 다시 로그인합니다.</p>
          {err && <div className="mt-3 whitespace-pre-wrap text-[13px] text-err">{err}</div>}
          <Button variant="ink" disabled={busy} onClick={reconnect} className="mt-4 w-full">{busy && <Loader2 size={16} className="animate-spin" />} 다시 연결</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid h-full place-items-center px-5">
      <form className="w-full max-w-[380px]" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr('');
        try { await login(token.trim()); history.replaceState(null, '', location.pathname); } catch (x: any) { setErr(x.message); }
        setBusy(false);
      }}>
        <Logo />
        <h1 className="mt-6 text-[22px] font-semibold tracking-tight">서버에 연결</h1>
        <p className="mt-1 text-[13.5px] text-muted">
          서버를 시작할 때 출력된 접속 토큰을 입력하세요. 한 번 로그인하면 이 기기는 기억됩니다.
        </p>
        <div className="mt-5 flex items-center gap-2 rounded-ctl border border-line bg-surface px-3 focus-within:border-line-strong">
          <KeyRound size={16} className="text-faint" />
          <input type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} placeholder="접속 토큰"
            autoComplete="current-password" className="h-11 w-full bg-transparent text-[15px] outline-none" />
        </div>
        {err && <div className="mt-2 text-[13px] text-err">{err}</div>}
        <Button variant="ink" type="submit" disabled={!token || busy} className="mt-3 w-full">{busy && <Loader2 size={16} className="animate-spin" />} 연결</Button>
        <p className="mt-4 text-[12px] leading-relaxed text-faint">
          토큰을 잊었다면 서버에서 <code className="font-mono">cat ~/.agentdeck/config.json</code> 으로 확인할 수 있습니다.
        </p>
      </form>
    </div>
  );
}
