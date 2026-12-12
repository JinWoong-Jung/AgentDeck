// The signed-in Claude / Codex accounts, at the bottom of the sidebar, with sign-in and sign-out.
import { useCallback, useEffect, useState } from 'react';
import clsx from 'clsx';
import { ChevronUp, ExternalLink, Copy, Loader2, LogIn, LogOut, Settings, Check } from 'lucide-react';
import type { AccountState, AgentKind, LoginFlow } from '../../../shared/types';
import { api, refreshUsage, toast } from '../store';
import { AgentMark, Button, Modal, agentLabel, useDismiss } from './ui';

export const planLabel = (p?: string) => {
  if (!p) return '';
  const s = p.replace(/^(claude|chatgpt)[_-]/i, '').replace(/[_-]/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};

let cache: AccountState[] | null = null;
const listeners = new Set<(a: AccountState[]) => void>();

export async function loadAccounts() {
  try {
    cache = await api<AccountState[]>('/api/accounts');
    listeners.forEach((f) => f(cache!));
  } catch { /* keep the last answer */ }
  return cache;
}

export function useAccounts() {
  const [list, setList] = useState<AccountState[] | null>(cache);
  useEffect(() => {
    listeners.add(setList);
    if (!cache) loadAccounts();
    const t = setInterval(() => { if (document.visibilityState === 'visible') loadAccounts(); }, 5 * 60_000);
    return () => { listeners.delete(setList); clearInterval(t); };
  }, []);
  return list;
}

function Avatar({ name, warn }: { name: string; warn: boolean }) {
  return (
    <span className="relative grid size-7 shrink-0 place-items-center rounded-full bg-claude text-[12.5px] font-semibold text-white">
      {(name.trim()[0] ?? '?').toUpperCase()}
      {warn && <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-surface-2 bg-err" />}
    </span>
  );
}

export function AccountBar({ onSettings }: { onSettings: () => void }) {
  const list = useAccounts();
  const [open, setOpen] = useState(false);
  const [login, setLogin] = useState<AgentKind | null>(null);
  const ref = useDismiss(open, () => setOpen(false));

  const claude = list?.find((a) => a.agent === 'claude');
  const codex = list?.find((a) => a.agent === 'codex');
  const main = claude?.loggedIn ? claude : codex?.loggedIn ? codex : claude;
  const name = main?.email ? main.email.split('@')[0] : list ? '로그인 필요' : '계정 확인 중…';
  const needs = !!list?.some((a) => a.loggedIn === false);

  return (
    <div ref={ref} className="relative border-t border-line px-2 py-1.5">
      <button onClick={() => setOpen((o) => !o)}
        className={clsx('flex w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left hover:bg-tint', open && 'bg-tint')}>
        <Avatar name={main?.email ?? '?'} warn={needs} />
        <span className="min-w-0 flex-1 truncate text-[14px]">
          <span className="font-medium">{name}</span>
          {main?.loggedIn && main.plan && <span className="text-muted"> · {planLabel(main.plan)}</span>}
          {needs && main?.loggedIn && <span className="text-[12px] text-err"> · 로그인 필요</span>}
        </span>
        <ChevronUp size={16} className={clsx('shrink-0 text-faint transition-transform', !open && 'rotate-180')} />
      </button>

      {open && (
        <div className="rise absolute bottom-full left-2 right-2 z-40 mb-1 rounded-card border border-line bg-surface p-1.5 shadow-card">
          {(['claude', 'codex'] as const).map((k) => {
            const a = list?.find((x) => x.agent === k);
            return <AccountRow key={k} agent={k} a={a} onLogin={() => { setOpen(false); setLogin(k); }} />;
          })}
          <div className="my-1 border-t border-line" />
          <button onClick={() => { setOpen(false); onSettings(); }}
            className="flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left text-[13.5px] text-muted hover:bg-tint hover:text-fg">
            <Settings size={15} /> 설정
          </button>
        </div>
      )}
      {login && <LoginDialog agent={login} onClose={() => setLogin(null)} />}
    </div>
  );
}

export function AccountRow({ agent, a, onLogin }: { agent: AgentKind; a?: AccountState; onLogin: () => void }) {
  const [busy, setBusy] = useState(false);
  async function logout() {
    if (!confirm(`${agentLabel(agent)}에서 로그아웃할까요? 이 서버의 ${agent === 'claude' ? 'Claude' : 'Codex'} 세션들이 로그인 전까지 동작하지 않습니다.`)) return;
    setBusy(true);
    try { await api(`/api/accounts/${agent}/logout`, { method: 'POST' }); await loadAccounts(); refreshUsage(); }
    catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }
  return (
    <div className="flex items-center gap-2.5 rounded-[8px] px-2.5 py-2">
      <AgentMark agent={agent} size={16} />
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium">{agentLabel(agent)}
          {a?.loggedIn && a.plan && <span className="ml-1.5 rounded-full bg-tint px-1.5 py-px text-[11px] font-medium text-muted">{planLabel(a.plan)}</span>}
        </div>
        <div className="truncate text-[12px] text-faint">
          {!a ? '확인 중…' : a.loggedIn ? [a.email, a.org && a.org !== a.email ? a.org : '', a.method].filter(Boolean).join(' · ') || '로그인됨'
            : a.loggedIn === false ? <span className="text-err">로그인되어 있지 않습니다</span> : (a.error ?? '확인할 수 없습니다')}
        </div>
      </div>
      {a?.loggedIn ? (
        <button disabled={busy} onClick={logout} title="로그아웃"
          className="grid size-8 shrink-0 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-fg disabled:opacity-40">
          {busy ? <Loader2 size={14} className="animate-spin" /> : <LogOut size={14} />}
        </button>
      ) : a && a.loggedIn === false ? (
        <Button size="sm" variant="ink" onClick={onLogin}><LogIn size={13} />로그인</Button>
      ) : null}
    </div>
  );
}

export function LoginDialog({ agent, onClose }: { agent: AgentKind; onClose: () => void }) {
  const [flow, setFlow] = useState<LoginFlow | null>(null);
  const [err, setErr] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [done, setDone] = useState(false);

  const finish = useCallback(async () => {
    setDone(true);
    await loadAccounts();
    refreshUsage();
    toast(`${agentLabel(agent)}에 로그인했습니다`);
    setTimeout(onClose, 900);
  }, [agent, onClose]);

  useEffect(() => {
    let gone = false;
    api<LoginFlow>(`/api/accounts/${agent}/login`, { method: 'POST' })
      .then((f) => { if (!gone) setFlow(f); })
      .catch((e) => { if (!gone) setErr(e.message); });
    return () => { gone = true; };
  }, [agent]);

  // follow the sign-in until the CLI reports it done (Codex always; Claude when its own browser callback finishes)
  useEffect(() => {
    if (!flow || done) return;
    const t = setInterval(async () => {
      const list = await loadAccounts();
      const a = list?.find((x) => x.agent === agent);
      if (a?.login?.done && !a.login.error) finish();
      else if (a?.login?.error) setErr(a.login.error);
      else if (a?.loggedIn && a.login === undefined) finish();
    }, 2000);
    return () => clearInterval(t);
  }, [flow, done, agent, finish]);

  const close = () => { if (!done) api(`/api/accounts/${agent}/cancel`, { method: 'POST' }).catch(() => {}); onClose(); };

  async function submit() {
    if (!code.trim()) return;
    setBusy(true); setErr('');
    try {
      const a = await api<AccountState>(`/api/accounts/${agent}/code`, { json: { code } });
      if (a.login?.error) setErr(a.login.error);
      else if (a.login?.done || a.loggedIn) finish();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  return (
    <Modal open onClose={close} title={`${agentLabel(agent)} 로그인`}>
      <div className="space-y-4 p-5 text-[13.5px]">
        {done ? (
          <div className="flex items-center gap-2 py-4 text-ok"><Check size={18} /> 로그인했습니다</div>
        ) : !flow ? (
          err ? <div className="whitespace-pre-wrap text-err">{err}</div>
            : <div className="flex items-center gap-2 text-faint"><Loader2 size={15} className="animate-spin" />서버에서 로그인을 준비하는 중…</div>
        ) : (
          <>
            <Step n={1} title={agent === 'claude' ? '아래 버튼으로 claude.ai 로그인 페이지를 엽니다' : '아래 버튼으로 OpenAI 로그인 페이지를 엽니다'}>
              <a href={flow.url} target="_blank" rel="noreferrer"
                className="mt-2 inline-flex h-9 items-center gap-1.5 rounded-ctl bg-ink px-3.5 text-[13.5px] font-medium text-ink-fg hover:bg-ink-hover">
                <ExternalLink size={14} /> 로그인 페이지 열기
              </a>
              <div className="mt-1.5 text-[12px] text-faint">휴대폰이나 다른 컴퓨터의 브라우저에서 열어도 됩니다.</div>
            </Step>
            {flow.needsCode ? (
              <Step n={2} title="로그인하면 나오는 코드를 복사해 붙여 넣습니다">
                <div className="mt-2 flex gap-2">
                  <input autoFocus value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
                    placeholder="코드 붙여 넣기" spellCheck={false}
                    className="h-9 min-w-0 flex-1 rounded-ctl border border-line bg-bg px-3 font-mono text-[13px] outline-none focus:border-line-strong" />
                  <Button variant="ink" disabled={busy || !code.trim()} onClick={submit}>{busy && <Loader2 size={14} className="animate-spin" />}확인</Button>
                </div>
              </Step>
            ) : (
              <Step n={2} title="페이지에 이 코드를 입력합니다">
                <div className="mt-2 flex items-center gap-2">
                  <code className="rounded-ctl border border-line bg-tint px-3 py-1.5 font-mono text-[18px] font-semibold tracking-wider">{flow.userCode}</code>
                  <button onClick={() => { navigator.clipboard?.writeText(flow.userCode ?? ''); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
                    className="grid size-9 place-items-center rounded-[9px] border border-line text-muted hover:bg-tint" title="복사">
                    {copied ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </div>
                <div className="mt-2 flex items-center gap-1.5 text-[12px] text-faint"><Loader2 size={12} className="animate-spin" />입력을 마치면 자동으로 넘어갑니다…</div>
              </Step>
            )}
            {err && <div className="whitespace-pre-wrap rounded-ctl bg-err-soft px-3 py-2 text-[12.5px] text-err">{err}</div>}
          </>
        )}
        <div className="flex justify-end"><Button variant="ghost" onClick={close}>{done ? '닫기' : '취소'}</Button></div>
      </div>
    </Modal>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-tint text-[12px] font-semibold text-muted">{n}</span>
      <div className="min-w-0 flex-1 pt-0.5"><div className="font-medium">{title}</div>{children}</div>
    </div>
  );
}
