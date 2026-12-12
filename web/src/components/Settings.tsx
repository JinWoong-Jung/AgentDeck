import { useEffect, useRef, useState } from 'react';
import {
  Bell, BellOff, LogOut, Send, RefreshCw, Loader2, Download, Laptop, User, SquarePlus, ShieldCheck, FileText, Plug,
  Smartphone, Server, Folder, Trash2, Plus, Copy, X, Power, ChartColumn,
} from 'lucide-react';
import clsx from 'clsx';
import QRCode from 'qrcode';
import type { AgentDefaults, AgentKind, Prefs, UpdateStatus, VersionInfo } from '../../../shared/types';
import { api, disablePush, enablePush, loadAgents, pushState, savePrefs, toast, useStore } from '../store';
import { AgentMark, Button, Modal, Select, agentLabel, shortPath } from './ui';
import { AccountRow, LoginDialog, loadAccounts, useAccounts } from './Account';
import { FolderPicker } from './NewSession';
import { effortOptions } from './Composer';
import { McpTab } from './Mcp';
import { UsageTab } from './UsageLog';

const newer = (a?: string, b?: string) => {
  if (!a || !b) return false;
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0), pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
};

interface RemoteStatus {
  bundled: boolean;
  tailscale: { installed: boolean; running: boolean; dnsName?: string; serveUrl?: string; error?: string };
  autostart: { available: boolean; enabled: boolean; linger: boolean; underSystemd: boolean; note?: string };
}
type RemoteResult = { ok: boolean; url?: string; needsSudo?: boolean; error?: string };

/** asks for the server account's sudo password when a step needs root; passed on once, never stored */
function SudoBox({ busy, onSubmit, onCancel }: { busy: boolean; onSubmit: (pw: string) => void; onCancel: () => void }) {
  const [pw, setPw] = useState('');
  return (
    <div className="mt-2 rounded-[10px] border border-line bg-tint/50 p-3">
      <div className="mb-2 text-[12px] text-muted">서버 계정의 sudo 비밀번호 (이번 한 번만 쓰고 저장하지 않습니다)</div>
      <div className="flex gap-2">
        <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && pw) onSubmit(pw); }}
          className="h-9 w-full rounded-[9px] border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-line-strong" />
        <Button size="sm" variant="ink" disabled={!pw || busy} onClick={() => onSubmit(pw)}>{busy && <Loader2 size={13} className="animate-spin" />}확인</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>취소</Button>
      </div>
    </div>
  );
}

function useRemote() {
  const [st, setSt] = useState<RemoteStatus | null>(null);
  const load = () => api<RemoteStatus>('/api/server/remote').then(setSt).catch(() => {});
  useEffect(() => { load(); }, []);
  return [st, load] as const;
}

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
        <Button size="sm" variant="ink" disabled={busy} onClick={onUpdate}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}{v.current === '설치 안 됨' ? '설치' : '업데이트'}</Button>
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

// ---------- small pieces ----------

function Switch({ on, onChange, disabled }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={disabled} onClick={() => onChange(!on)}
      className={clsx('relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors disabled:opacity-40', on ? 'bg-ink' : 'bg-line-strong')}>
      <span className={clsx('absolute top-[3px] size-4 rounded-full bg-surface shadow transition-all', on ? 'left-[19px]' : 'left-[3px]')} />
    </button>
  );
}

function Section({ title, hint, children, right }: { title: string; hint?: React.ReactNode; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="mb-6 last:mb-0">
      <div className="mb-2 flex items-end gap-2">
        <h3 className="text-[13px] font-semibold text-muted">{title}</h3>
        <div className="ml-auto">{right}</div>
      </div>
      {children}
      {hint && <p className="mt-2 text-[12px] leading-relaxed text-faint">{hint}</p>}
    </section>
  );
}

function Row({ title, sub, children }: { title: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium">{title}</div>
        {sub && <div className="text-[12px] leading-snug text-faint">{sub}</div>}
      </div>
      {children}
    </div>
  );
}

const box = 'divide-y divide-line rounded-ctl border border-line';
const input = 'h-9 w-full rounded-[9px] border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-line-strong';

function AgentTabs({ value, onChange }: { value: AgentKind; onChange: (a: AgentKind) => void }) {
  return (
    <div className="mb-3 inline-flex rounded-[10px] border border-line p-0.5">
      {(['claude', 'codex'] as const).map((a) => (
        <button key={a} onClick={() => onChange(a)}
          className={clsx('flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[13px] font-medium', value === a ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>
          <AgentMark agent={a} size={14} />{agentLabel(a)}
        </button>
      ))}
    </div>
  );
}

// ---------- 계정 ----------

function AccountTab() {
  const list = useAccounts();
  const agents = useStore((s) => s.agents);
  const [login, setLogin] = useState<AgentKind | null>(null);
  useEffect(() => { loadAccounts(); }, []);
  return (
    <>
      <Section title="에이전트 계정" hint={<>서버에 로그인된 계정(<code>~/.claude</code>, <code>~/.codex</code>)을 모든 기기가 함께 씁니다. 바꾸면 열려 있는 세션도 새 계정으로 이어집니다.</>}>
        <div className={clsx(box, 'p-1')}>
          {(['claude', 'codex'] as const).map((k) => (
            <AccountRow key={k} agent={k} a={list?.find((x) => x.agent === k)} onLogin={() => setLogin(k)} />
          ))}
        </div>
      </Section>
      <Section title="CLI 상태">
        <div className={box}>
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
      </Section>
      <Section title="이 기기">
        <Button variant="outline" onClick={async () => { await api('/api/logout', { method: 'POST' }); location.reload(); }}>
          <LogOut size={15} /> 이 기기에서 AgentDeck 로그아웃
        </Button>
      </Section>
      {login && <LoginDialog agent={login} onClose={() => { setLogin(null); loadAccounts(); }} />}
    </>
  );
}

// ---------- 새 세션 ----------

const LAST = '__last';

function DefaultsTab() {
  const prefs = useStore((s) => s.prefs);
  const agents = useStore((s) => s.agents);
  const home = useStore((s) => s.home);
  const defaultCwd = useStore((s) => s.defaultCwd);
  const [picker, setPicker] = useState(false);
  const d = prefs.defaults;
  const save = (patch: Partial<Prefs['defaults']>) => savePrefs({ defaults: { ...d, ...patch } }).catch((e) => toast(e.message, 'error'));
  const setAgentDef = (agent: AgentKind, k: keyof AgentDefaults, v: string) => {
    const cur = { ...(d[agent] ?? {}) };
    if (v === LAST) delete cur[k]; else cur[k] = v;
    save({ [agent]: cur });
  };

  return (
    <>
      <Section title="기본으로 고를 것" hint="‘마지막 사용’은 이 기기에서 지난번에 고른 값을 그대로 씁니다. 여기서 정한 값은 모든 기기에 적용되고, 새 세션 화면에서 언제든 바꿀 수 있습니다.">
        <div className={box}>
          <Row title="에이전트">
            <Select align="right" value={d.agent ?? LAST} onChange={(v) => save({ agent: v === LAST ? undefined : (v as AgentKind) })}
              options={[{ id: LAST, label: '마지막 사용' }, { id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }]} />
          </Row>
          <Row title="작업 폴더" sub={d.cwd ? <span className="font-mono">{shortPath(d.cwd, home)}</span> : '마지막 사용'}>
            {d.cwd && <Button size="sm" variant="ghost" onClick={() => save({ cwd: undefined })}><X size={13} />지우기</Button>}
            <Button size="sm" variant="outline" onClick={() => setPicker(true)}><Folder size={13} />고르기</Button>
          </Row>
        </div>
      </Section>
      {(['claude', 'codex'] as const).map((agent) => {
        const info = agents.find((a) => a.agent === agent);
        const ad = d[agent] ?? {};
        const efforts = effortOptions(info, agent, ad.model || undefined, ad.effort || undefined);
        return (
          <Section key={agent} title={agentLabel(agent)}>
            {!info ? <div className="text-[13px] text-faint">불러오는 중…</div> : (
              <div className={box}>
                <Row title="모델">
                  <Select align="right" value={ad.model ?? LAST} onChange={(v) => setAgentDef(agent, 'model', v)}
                    options={[{ id: LAST, label: '마지막 사용' }, ...info.models.map((m) => ({ id: m.id, label: m.label, description: m.description }))]} />
                </Row>
                {efforts.length > 0 && (
                  <Row title="노력">
                    <Select align="right" value={ad.effort ?? LAST} onChange={(v) => setAgentDef(agent, 'effort', v)}
                      options={[{ id: LAST, label: '마지막 사용' }, ...efforts]} />
                  </Row>
                )}
                <Row title="권한 모드">
                  <Select align="right" value={ad.mode ?? LAST} onChange={(v) => setAgentDef(agent, 'mode', v)}
                    options={[{ id: LAST, label: `에이전트 기본 (${info.modes.find((m) => m.id === info.defaultMode)?.label ?? info.defaultMode})` }, ...info.modes]} />
                </Row>
              </div>
            )}
          </Section>
        );
      })}
      <FolderPicker open={picker} initial={d.cwd || defaultCwd} onPick={(p) => save({ cwd: p })} onClose={() => setPicker(false)} />
    </>
  );
}

// ---------- 알림 ----------

function NotifyTab() {
  const prefs = useStore((s) => s.prefs);
  const [push, setPush] = useState<'unsupported' | 'denied' | 'on' | 'off' | null>(null);
  const [busy, setBusy] = useState(false);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const desktop = !!(window as any).agentdeck?.desktop;
  const n = prefs.notify;
  const save = (patch: Partial<Prefs['notify']>) =>
    savePrefs({ notify: { ...n, ...patch, quiet: { ...n.quiet, ...(patch.quiet ?? {}), tz: new Date().getTimezoneOffset() } } }).catch((e) => toast(e.message, 'error'));

  useEffect(() => { pushState().then(setPush); }, []);

  async function togglePush() {
    setBusy(true);
    try {
      if (push === 'on') await disablePush(); else await enablePush();
      setPush(await pushState());
    } catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }

  return (
    <>
      <Section title="이 기기">
        {desktop ? (
          <div className="flex items-center gap-3 rounded-ctl border border-line p-3.5">
            <Bell size={18} className="text-ok" />
            <div className="min-w-0 flex-1 text-[13.5px]">
              <div className="font-medium">macOS 알림</div>
              <div className="text-[12.5px] text-faint">앱이 켜져 있는 동안 아래에서 고른 알림을 보냅니다</div>
            </div>
            <Button size="sm" variant="outline" onClick={() => Notification.requestPermission().then((p) => toast(p === 'granted' ? '알림이 허용되었습니다' : '시스템 설정에서 알림을 허용해 주세요'))}>권한 확인</Button>
          </div>
        ) : (
          <div className="rounded-ctl border border-line p-3.5">
            <div className="flex items-center gap-3">
              {push === 'on' ? <Bell size={18} className="text-ok" /> : <BellOff size={18} className="text-faint" />}
              <div className="min-w-0 flex-1 text-[13.5px]">
                <div className="font-medium">푸시 알림</div>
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
      </Section>
      <Section title="무엇을 알릴까" hint="모든 기기(푸시와 Mac 앱)에 똑같이 적용됩니다. 지금 보고 있는 세션은 알리지 않습니다.">
        <div className={box}>
          <Row title="승인 요청" sub="에이전트가 도구 사용 허락을 기다릴 때"><Switch on={n.approval} onChange={(v) => save({ approval: v })} /></Row>
          <Row title="작업 완료" sub="일반 세션이 할 일을 마쳤을 때"><Switch on={n.done} onChange={(v) => save({ done: v })} /></Row>
          <Row title="오류" sub="세션이 오류로 멈췄을 때"><Switch on={n.error} onChange={(v) => save({ error: v })} /></Row>
          <Row title="팀원 보고" sub="팀의 하위 에이전트가 일을 마쳤을 때 (메인 에이전트에게 전달되는 보고)"><Switch on={n.team} onChange={(v) => save({ team: v })} /></Row>
          <Row title="소리" sub="Mac 앱 알림에 소리를 냅니다 (휴대폰 푸시는 기기 설정을 따릅니다)"><Switch on={n.sound} onChange={(v) => save({ sound: v })} /></Row>
        </div>
      </Section>
      <Section title="방해 금지 시간">
        <div className={box}>
          <Row title="방해 금지" sub={n.quiet.enabled ? `${n.quiet.from} ~ ${n.quiet.to}에는 알리지 않습니다` : '꺼짐'}>
            <Switch on={n.quiet.enabled} onChange={(v) => save({ quiet: { ...n.quiet, enabled: v } })} />
          </Row>
          {n.quiet.enabled && (
            <div className="flex items-center gap-2 px-3.5 py-2.5 text-[13px]">
              <input type="time" value={n.quiet.from} onChange={(e) => e.target.value && save({ quiet: { ...n.quiet, from: e.target.value } })} className={clsx(input, 'w-[120px]')} />
              <span className="text-faint">부터</span>
              <input type="time" value={n.quiet.to} onChange={(e) => e.target.value && save({ quiet: { ...n.quiet, to: e.target.value } })} className={clsx(input, 'w-[120px]')} />
              <span className="text-faint">까지</span>
            </div>
          )}
        </div>
      </Section>
    </>
  );
}

// ---------- 권한 규칙 ----------

type Rules = { allow: string[]; ask: string[]; deny: string[]; file: string };

function PermissionsTab() {
  const [rules, setRules] = useState<Rules | null>(null);
  const [text, setText] = useState({ allow: '', ask: '', deny: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const fill = (r: Rules) => { setRules(r); setText({ allow: r.allow.join('\n'), ask: r.ask.join('\n'), deny: r.deny.join('\n') }); };
  useEffect(() => { api<Rules>('/api/agent-config/permissions').then(fill).catch((e) => setErr(e.message)); }, []);
  const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
  const dirty = !!rules && (['allow', 'ask', 'deny'] as const).some((k) => lines(text[k]).join('\n') !== rules[k].join('\n'));

  async function save() {
    setBusy(true);
    try { fill(await api<Rules>('/api/agent-config/permissions', { method: 'PUT', json: { allow: lines(text.allow), ask: lines(text.ask), deny: lines(text.deny) } })); toast('권한 규칙을 저장했습니다'); }
    catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }

  const groups = [
    ['allow', '항상 허용', '묻지 않고 바로 실행합니다', 'Bash(npm run test:*)\nRead(./src/**)'],
    ['ask', '항상 묻기', '허용 모드에서도 승인을 받습니다', 'Bash(git push:*)'],
    ['deny', '항상 거부', '어떤 모드에서도 실행하지 않습니다', 'Read(./.env)\nBash(rm -rf:*)'],
  ] as const;

  if (err) return <div className="text-[13px] text-err">{err}</div>;
  if (!rules) return <div className="flex items-center gap-2 text-[13px] text-faint"><Loader2 size={14} className="animate-spin" />불러오는 중…</div>;
  return (
    <Section title="Claude Code 권한 규칙"
      hint={<>한 줄에 규칙 하나. <code>도구(패턴)</code> 꼴로 적습니다(예: <code>Bash(npm run:*)</code>, <code>Edit(./docs/**)</code>, <code>WebFetch(domain:github.com)</code>). 거부 → 묻기 → 허용 순으로 먼저 맞는 규칙이 이깁니다. 저장 위치: <code>{rules.file}</code> — 새 세션부터 적용됩니다. Codex는 세션의 권한 모드(샌드박스)로 정합니다.</>}
      right={<Button size="sm" variant="ink" disabled={!dirty || busy} onClick={save}>{busy && <Loader2 size={13} className="animate-spin" />}저장</Button>}>
      <div className="grid gap-3">
        {groups.map(([k, title, sub, ph]) => (
          <label key={k} className="block">
            <div className="mb-1 flex items-baseline gap-2 text-[13px]">
              <span className={clsx('font-medium', k === 'allow' ? 'text-ok' : k === 'deny' ? 'text-err' : 'text-warn')}>{title}</span>
              <span className="text-[12px] text-faint">{sub}</span>
              <span className="ml-auto text-[11.5px] text-faint">{lines(text[k]).length}개</span>
            </div>
            <textarea value={text[k]} onChange={(e) => setText((t) => ({ ...t, [k]: e.target.value }))} rows={4} placeholder={ph} spellCheck={false}
              className="block w-full resize-y rounded-[10px] border border-line bg-bg px-3 py-2 font-mono text-[12.5px] leading-relaxed outline-none placeholder:text-faint/70 focus:border-line-strong" />
          </label>
        ))}
      </div>
    </Section>
  );
}

// ---------- 지침 파일 ----------

function MemoryTab() {
  const home = useStore((s) => s.home);
  const defaultCwd = useStore((s) => s.defaultCwd);
  const [agent, setAgent] = useState<AgentKind>('claude');
  const [scope, setScope] = useState<'global' | 'project'>('global');
  const [cwd, setCwd] = useState(() => localStorage.getItem('cwd') || defaultCwd);
  const [doc, setDoc] = useState<{ path: string; exists: boolean; content: string } | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState(false);
  const q = `agent=${agent}&scope=${scope}${scope === 'project' ? `&cwd=${encodeURIComponent(cwd)}` : ''}`;
  useEffect(() => {
    setDoc(null);
    api<{ path: string; exists: boolean; content: string }>(`/api/agent-config/memory?${q}`)
      .then((d) => { setDoc(d); setText(d.content); }).catch((e) => toast(e.message, 'error'));
  }, [q]);
  const file = agent === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';

  async function save() {
    setBusy(true);
    try { const d = await api<typeof doc>(`/api/agent-config/memory?${q}`, { method: 'PUT', json: { content: text } }); setDoc(d); toast(`${file}을(를) 저장했습니다`); }
    catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }

  return (
    <Section title="지침 파일"
      hint={`${agentLabel(agent)}이(가) 세션을 시작할 때 읽는 지침입니다. 전역 파일은 모든 프로젝트에, 프로젝트 파일은 그 폴더에서만 쓰입니다. 새 세션부터 적용됩니다.`}
      right={<Button size="sm" variant="ink" disabled={!doc || busy || text === doc.content} onClick={save}>{busy && <Loader2 size={13} className="animate-spin" />}저장</Button>}>
      <div className="flex flex-wrap items-center gap-2">
        <AgentTabs value={agent} onChange={setAgent} />
        <div className="mb-3 inline-flex rounded-[10px] border border-line p-0.5">
          {([['global', '전역'], ['project', '프로젝트']] as const).map(([k, l]) => (
            <button key={k} onClick={() => setScope(k)}
              className={clsx('rounded-[8px] px-3 py-1.5 text-[13px] font-medium', scope === k ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>{l}</button>
          ))}
        </div>
        {scope === 'project' && (
          <button onClick={() => setPicker(true)} className="mb-3 flex min-w-0 items-center gap-1.5 rounded-[9px] border border-line px-2.5 py-1.5 text-[12.5px] hover:border-line-strong">
            <Folder size={13} className="shrink-0 text-muted" /><span className="truncate font-mono">{shortPath(cwd, home)}</span>
          </button>
        )}
      </div>
      <div className="mb-1.5 truncate font-mono text-[11.5px] text-faint">{doc ? `${doc.path}${doc.exists ? '' : ' — 아직 없음, 저장하면 만듭니다'}` : '불러오는 중…'}</div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} disabled={!doc} spellCheck={false}
        placeholder={`# ${file}\n\n- 답변은 한국어로\n- 테스트는 npm test로 돌린다`}
        className="block h-[44dvh] min-h-[220px] w-full resize-y rounded-[10px] border border-line bg-bg px-3 py-2.5 font-mono text-[12.5px] leading-relaxed outline-none placeholder:text-faint/70 focus:border-line-strong" />
      <FolderPicker open={picker} initial={cwd} onPick={setCwd} onClose={() => setPicker(false)} />
    </Section>
  );
}

// ---------- 기기 연결 ----------

function PairTab() {
  const prefs = useStore((s) => s.prefs);
  const [pair, setPair] = useState<{ token: string; urls: { url: string; label: string }[] } | null>(null);
  const [url, setUrl] = useState('');
  const [qr, setQr] = useState('');
  const [show, setShow] = useState(false);
  useEffect(() => {
    api<typeof pair>('/api/pair').then((p) => { setPair(p); setUrl(p!.urls[0]?.url ?? location.origin); }).catch((e) => toast(e.message, 'error'));
  }, []);
  const link = pair && url ? `${url.replace(/\/+$/, '')}/login?token=${pair.token}` : '';
  useEffect(() => {
    if (!link || !show) { setQr(''); return; }
    QRCode.toDataURL(link, { margin: 1, width: 440, errorCorrectionLevel: 'M' }).then(setQr).catch(() => setQr(''));
  }, [link, show]);
  const saved = (prefs.publicUrl ?? '') === url.replace(/\/+$/, '');
  const [remote, reloadRemote] = useRemote();
  const [tsBusy, setTsBusy] = useState(false);
  const [tsSudo, setTsSudo] = useState(false);
  const [tsErr, setTsErr] = useState('');
  async function serve(password?: string) {
    setTsBusy(true); setTsErr('');
    try {
      const r = await api<RemoteResult>('/api/server/tailscale-serve', { json: { password } });
      if (r.ok) {
        setTsSudo(false);
        if (r.url) { setUrl(r.url); toast('HTTPS 주소를 만들었습니다'); }
        await api<Prefs>('/api/prefs').then((p) => useStore.setState({ prefs: p })).catch(() => {});
        reloadRemote();
      } else { setTsErr(r.error ?? '실패했습니다'); setTsSudo(!!r.needsSudo); }
    } catch (e: any) { setTsErr(e.message); }
    setTsBusy(false);
  }
  const ts = remote?.tailscale;

  return (
    <>
      {remote && !remote.bundled && (
        <Section title="HTTPS 주소 (Tailscale)"
          hint="휴대폰과 이 서버가 같은 Tailscale 계정에 있으면, 이 주소로 어디서나 접속하고 푸시 알림도 받을 수 있습니다. 공개 인터넷에는 열리지 않습니다.">
          {!ts?.installed ? <div className="text-[12.5px] text-faint">이 서버에는 Tailscale이 설치되어 있지 않습니다.</div>
            : !ts.running ? <div className="text-[12.5px] text-faint">Tailscale이 꺼져 있거나 로그인되어 있지 않습니다{ts.error ? ` (${ts.error})` : ''}.</div>
            : ts.serveUrl ? (
              <div className="flex items-center gap-2 text-[12.5px]">
                <span className="rounded-full bg-ok-soft px-2 py-0.5 text-[11.5px] text-ok">켜짐</span>
                <code className="truncate font-mono text-fg">{ts.serveUrl}</code>
                {url !== ts.serveUrl && <Button size="sm" variant="outline" onClick={() => setUrl(ts.serveUrl!)}>이 주소 쓰기</Button>}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="ink" disabled={tsBusy} onClick={() => serve()}>{tsBusy && !tsSudo && <Loader2 size={13} className="animate-spin" />}HTTPS 주소 만들기</Button>
                <span className="text-[12px] text-faint">https://{ts.dnsName ?? '…ts.net'}</span>
              </div>
            )}
          {tsErr && <div className="mt-2 text-[12px] text-err">{tsErr}</div>}
          {tsSudo && <SudoBox busy={tsBusy} onSubmit={(pw) => serve(pw)} onCancel={() => { setTsSudo(false); setTsErr(''); }} />}
        </Section>
      )}
      <Section title="휴대폰·다른 기기 연결"
        hint="휴대폰 카메라로 QR을 찍으면 이 서버에 바로 로그인됩니다. 휴대폰이 이 주소에 닿을 수 있어야 하고, 푸시 알림은 HTTPS 주소에서만 됩니다.">
        <label className="mb-1 block text-[12.5px] text-muted">접속 주소</label>
        <div className="flex gap-2">
          <input value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} className={clsx(input, 'font-mono')} placeholder="https://pixel-lab.tailnet.ts.net" />
          <Button size="sm" variant="outline" disabled={!url.trim() || saved} onClick={() => savePrefs({ publicUrl: url.trim().replace(/\/+$/, '') }).then(() => toast('주소를 저장했습니다'))}>
            {saved ? '저장됨' : '저장'}
          </Button>
        </div>
        {pair && pair.urls.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {pair.urls.map((u) => (
              <button key={u.url} onClick={() => setUrl(u.url)} title={u.label}
                className={clsx('rounded-full border px-2.5 py-1 font-mono text-[11.5px]', u.url === url ? 'border-ink bg-tint' : 'border-line text-muted hover:text-fg')}>
                {u.url.replace(/^https?:\/\//, '')} <span className="font-sans text-faint">· {u.label}</span>
              </button>
            ))}
          </div>
        )}
      </Section>
      <Section title="QR 코드">
        <div className="flex flex-col items-center gap-3 rounded-ctl border border-line p-5 sm:flex-row sm:items-start">
          <div className="grid size-[220px] shrink-0 place-items-center rounded-[12px] bg-white p-2.5">
            {show && qr ? <img src={qr} alt="연결 QR" className="size-full" style={{ imageRendering: 'pixelated' }} />
              : <button onClick={() => setShow(true)} className="flex flex-col items-center gap-2 text-[13px] text-neutral-500"><Smartphone size={28} />눌러서 QR 보기</button>}
          </div>
          <div className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-muted">
            <p className="mb-2 rounded-[10px] bg-warn/10 px-3 py-2 text-warn">이 QR과 링크에는 서버 토큰이 들어 있어 비밀번호와 같습니다. 화면을 공유 중이라면 열지 마세요.</p>
            <p>한 번 로그인하면 그 기기는 계속 로그인 상태로 남습니다. iPhone은 Safari로 연 뒤 공유 → 홈 화면에 추가하면 앱처럼 쓸 수 있습니다.</p>
            {show && link && (
              <div className="mt-3 flex gap-2">
                <Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(link).then(() => toast('링크를 복사했습니다'))}><Copy size={13} />링크 복사</Button>
                <Button size="sm" variant="ghost" onClick={() => setShow(false)}>숨기기</Button>
              </div>
            )}
          </div>
        </div>
      </Section>
    </>
  );
}

// ---------- 서버 ----------

function ServerTab() {
  const [log, setLog] = useState<{ lines: string[]; pid: number; startedAt: number; version: string } | null>(null);
  const [restarting, setRestarting] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const pid = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const l = await api<NonNullable<typeof log>>('/api/server/log?n=400');
        if (!alive) return;
        if (pid.current && l.pid !== pid.current && restarting) { location.reload(); return; }
        pid.current ??= l.pid;
        setLog(l);
      } catch { /* restarting */ }
    };
    load();
    const t = setInterval(load, restarting ? 1000 : 3000);
    return () => { alive = false; clearInterval(t); };
  }, [restarting]);

  useEffect(() => { if (stick.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [log?.lines.length]);

  async function restart() {
    if (!confirm('AgentDeck 서버를 다시 시작할까요? 진행 중인 응답은 끊기고, 세션은 다시 켜진 뒤 이어서 쓸 수 있습니다.')) return;
    try { await api('/api/server/restart', { method: 'POST' }); setRestarting(true); }
    catch (e: any) { toast(e.message, 'error'); }
  }

  const up = log ? Math.max(0, Math.round((Date.now() - log.startedAt) / 60000)) : 0;
  return (
    <>
      <Section title="서버" right={<Button size="sm" variant="outline" disabled={restarting} onClick={restart}>{restarting ? <Loader2 size={13} className="animate-spin" /> : <Power size={13} />}{restarting ? '다시 켜는 중…' : '다시 시작'}</Button>}>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-muted">
          <span>버전 <span className="font-mono text-fg">{log?.version ?? '…'}</span></span>
          <span>PID <span className="font-mono text-fg">{log?.pid ?? '…'}</span></span>
          <span>켜진 지 <span className="text-fg">{up < 60 ? `${up}분` : up < 1440 ? `${Math.floor(up / 60)}시간 ${up % 60}분` : `${Math.floor(up / 1440)}일`}</span></span>
        </div>
      </Section>
      <AutostartSection />
      <Section title="최근 로그" hint="서버가 켜진 뒤 출력한 마지막 400줄입니다. 3초마다 새로 읽습니다.">
        <pre ref={pre} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}
          className="h-[48dvh] min-h-[240px] overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-tint px-3 py-2 font-mono text-[11px] leading-relaxed text-muted">
          {log ? (log.lines.join('\n') || '(아직 출력이 없습니다)') : '불러오는 중…'}
        </pre>
      </Section>
    </>
  );
}

function AutostartSection() {
  const [remote, reload] = useRemote();
  const [busy, setBusy] = useState(false);
  const [sudo, setSudo] = useState(false);
  const [err, setErr] = useState('');
  if (!remote || remote.bundled) return null;
  const a = remote.autostart;
  async function set(enable: boolean, password?: string) {
    setBusy(true); setErr('');
    try {
      const r = await api<RemoteResult>('/api/server/autostart', { json: { enable, password } });
      if (r.ok) { setSudo(false); toast(enable ? '재부팅 후에도 켜지도록 했습니다' : '자동 시작을 껐습니다'); }
      else { setErr(r.error ?? '실패했습니다'); setSudo(!!r.needsSudo); }
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
    reload();
  }
  return (
    <Section title="자동 시작">
      <Row title="서버가 재부팅돼도 AgentDeck 켜 두기"
        sub={!a.available ? a.note : a.enabled ? (a.linger ? '켜져 있습니다. 아무도 로그인하지 않아도 부팅 때 켜집니다.' : '켜져 있습니다. 다만 이 계정이 로그인해야 켜집니다.') : 'systemd 사용자 서비스로 등록합니다. 지금 켜져 있는 서버는 그대로 둡니다.'}>
        {busy ? <Loader2 size={15} className="animate-spin text-faint" /> : <Switch on={a.enabled} disabled={!a.available} onChange={(v) => set(v)} />}
      </Row>
      {a.available && a.enabled && !a.linger && !sudo && (
        <button onClick={() => setSudo(true)} className="mt-1 text-[12px] text-faint underline underline-offset-2 hover:text-fg">로그인 없이도 켜지게 하기 (sudo 필요)</button>
      )}
      {err && <div className="mt-2 text-[12px] text-err">{err}</div>}
      {sudo && <SudoBox busy={busy} onSubmit={(pw) => set(true, pw)} onCancel={() => { setSudo(false); setErr(''); }} />}
    </Section>
  );
}

// ---------- the modal ----------

const TABS = [
  ['account', '계정', User],
  ['usage', '사용 내역', ChartColumn],
  ['defaults', '새 세션', SquarePlus],
  ['notify', '알림', Bell],
  ['permissions', '권한 규칙', ShieldCheck],
  ['memory', '지침 파일', FileText],
  ['mcp', 'MCP', Plug],
  ['pair', '기기 연결', Smartphone],
  ['update', '업데이트', Download],
  ['server', '서버', Server],
] as const;
type Tab = (typeof TABS)[number][0];

export function SettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem('settingsTab') as Tab) || 'account');
  useEffect(() => { localStorage.setItem('settingsTab', tab); }, [tab]);

  return (
    <Modal open={open} onClose={onClose} title="설정" wide>
      <div className="flex flex-col sm:h-[min(680px,78dvh)] sm:flex-row">
        <nav className="sticky top-[53px] z-[5] flex shrink-0 gap-0.5 overflow-x-auto border-b border-line bg-surface px-2 py-1.5 sm:static sm:w-[168px] sm:flex-col sm:overflow-visible sm:border-b-0 sm:border-r sm:py-2">
          {TABS.map(([k, label, Icon]) => (
            <button key={k} onClick={() => setTab(k)}
              className={clsx('flex shrink-0 items-center gap-2 whitespace-nowrap rounded-[9px] px-2.5 py-2 text-left text-[13.5px]',
                tab === k ? 'bg-tint font-medium text-fg' : 'text-muted hover:bg-tint/60 hover:text-fg')}>
              <Icon size={15} className="shrink-0" />{label}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1 overflow-y-auto p-5">
          {tab === 'account' && <AccountTab />}
          {tab === 'usage' && <UsageTab />}
          {tab === 'defaults' && <DefaultsTab />}
          {tab === 'notify' && <NotifyTab />}
          {tab === 'permissions' && <PermissionsTab />}
          {tab === 'memory' && <MemoryTab />}
          {tab === 'mcp' && <McpTab />}
          {tab === 'pair' && <PairTab />}
          {tab === 'update' && <Section title="업데이트"><UpdateSection open={open} /></Section>}
          {tab === 'server' && <ServerTab />}
        </div>
      </div>
    </Modal>
  );
}
