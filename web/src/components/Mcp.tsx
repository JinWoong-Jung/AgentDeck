// Settings → MCP: the agents' MCP servers, their live state, signing in (OAuth) and a few well-known services.
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, KeyRound, Loader2, LogIn, Plug, Plus, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import type { AgentKind, McpAuthFlow, McpEntry, McpLive } from '../../../shared/types';
import { api, toast } from '../store';
import { AgentMark, Button, Modal, agentLabel } from './ui';
import { BrandIcon, brandOf } from './brands';

interface Preset {
  name: string; label: string; url: string; desc: string;
  /** Google Workspace: needs an OAuth client made in Google Cloud */
  google?: boolean;
}

// official hosted MCP servers; each signs in with the service's own OAuth page
const PRESETS: Preset[] = [
  { name: 'notion', label: 'Notion', url: 'https://mcp.notion.com/mcp', desc: '페이지·데이터베이스 찾기, 읽기, 쓰기' },
  { name: 'canva', label: 'Canva', url: 'https://mcp.canva.com/mcp', desc: '디자인 만들기·찾기·내보내기' },
  { name: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', desc: '저장소, 이슈, PR' },
  { name: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', desc: '이슈와 프로젝트' },
  { name: 'sentry', label: 'Sentry', url: 'https://mcp.sentry.dev/mcp', desc: '오류와 성능 이슈' },
  { name: 'figma', label: 'Figma', url: 'https://mcp.figma.com/mcp', desc: '디자인 파일 읽기' },
  { name: 'gmail', label: 'Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1', desc: '메일 찾기·읽기·초안', google: true },
  { name: 'google-drive', label: 'Google Drive', url: 'https://drivemcp.googleapis.com/mcp/v1', desc: '파일 찾기·읽기', google: true },
];
const GOOGLE_GUIDE = 'https://developers.google.com/workspace/guides/configure-mcp-servers';

const input = 'h-9 w-full rounded-[9px] border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-line-strong';

function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
      className={clsx('relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors', on ? 'bg-ink' : 'bg-line-strong')}>
      <span className={clsx('absolute top-[3px] size-4 rounded-full bg-surface shadow transition-all', on ? 'left-[19px]' : 'left-[3px]')} />
    </button>
  );
}

function Badge({ tone, children, title }: { tone: 'ok' | 'warn' | 'err' | 'mute'; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={clsx('inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10.5px] font-medium',
      tone === 'ok' ? 'bg-ok-soft text-ok' : tone === 'warn' ? 'bg-warn-soft text-warn' : tone === 'err' ? 'bg-err/10 text-err' : 'bg-tint text-muted')}>
      {children}
    </span>
  );
}

type State = 'connected' | 'needs-auth' | 'failed' | 'pending' | 'disabled' | 'signed-in' | undefined;

function stateOf(agent: AgentKind, m: McpEntry, live?: McpLive, loading?: boolean): State {
  if (!m.enabled) return 'disabled';
  if (agent === 'codex') return m.auth === 'ok' ? 'signed-in' : m.auth === 'needed' ? 'needs-auth' : undefined;
  if (!live) return loading ? 'pending' : undefined;
  return live.status;
}

function StateBadge({ s, error }: { s: State; error?: string }) {
  if (s === 'connected') return <Badge tone="ok">연결됨</Badge>;
  if (s === 'signed-in') return <Badge tone="ok">로그인됨</Badge>;
  if (s === 'needs-auth') return <Badge tone="warn">인증 필요</Badge>;
  if (s === 'failed') return <Badge tone="err" title={error}>연결 실패</Badge>;
  if (s === 'pending') return <Badge tone="mute"><Loader2 size={9} className="animate-spin" />확인 중</Badge>;
  return null;
}

export function McpTab() {
  const [agent, setAgent] = useState<AgentKind>('claude');
  const [list, setList] = useState<McpEntry[] | null>(null);
  const [live, setLive] = useState<McpLive[] | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', type: 'stdio' as 'stdio' | 'http', target: '', env: '' });
  const [google, setGoogle] = useState<Preset | null>(null);
  const [auth, setAuth] = useState<string | null>(null);
  const base = `/api/agent-config/mcp/${agent}`;
  const gen = useRef(0);

  const loadLive = () => {
    if (agent !== 'claude') return;
    const my = gen.current;
    setLiveLoading(true);
    api<McpLive[]>('/api/agent-config/mcp-status/claude')
      .then((l) => { if (gen.current === my) setLive(l); })
      .catch(() => { if (gen.current === my) setLive([]); })
      .finally(() => { if (gen.current === my) setLiveLoading(false); });
  };
  const load = () => {
    setErr('');
    return api<McpEntry[]>(base).then(setList).catch((e) => setErr(e.message));
  };
  useEffect(() => {
    gen.current++;
    setList(null); setLive(null); setAdding(false);
    load();
    loadLive();
  }, [agent]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(key: string, f: () => Promise<unknown>, refreshLive = true) {
    setBusy(key);
    try { const r = await f(); if (Array.isArray(r)) setList(r as McpEntry[]); else await load(); if (refreshLive) loadLive(); }
    catch (e: any) { toast(e.message, 'error'); }
    setBusy(null);
  }

  async function addPreset(p: Preset, client?: { id: string; secret: string }) {
    setBusy(`preset:${p.name}`);
    try {
      setList(await api<McpEntry[]>(base, { json: { name: p.name, type: 'http', url: p.url, clientId: client?.id, clientSecret: client?.secret } }));
      setAuth(p.name); // sign in right away
    } catch (e: any) { toast(e.message, 'error'); }
    setBusy(null);
  }

  const addCustom = () => act('add', async () => {
    const r = await api<McpEntry[]>(base, {
      json: {
        name: form.name.trim(), type: form.type,
        ...(form.type === 'stdio' ? { command: form.target.trim() } : { url: form.target.trim() }),
        env: form.env.split('\n').map((x) => x.trim()).filter(Boolean),
      },
    });
    setForm({ name: '', type: 'stdio', target: '', env: '' }); setAdding(false);
    return r;
  });

  const liveOf = (n: string) => live?.find((x) => x.name === n);
  // claude.ai connectors reach Claude Code through the claude.ai sign-in; they are managed on claude.ai
  const connectors = (live ?? []).filter((x) => x.source === 'claudeai' && !list?.some((m) => m.name === x.name));
  const has = (p: Preset) => list?.some((m) => m.name === p.name || m.target.replace(/\/+$/, '') === p.url.replace(/\/+$/, ''));

  return (
    <>
      <div className="mb-2 flex items-center gap-2">
        <div className="inline-flex rounded-[10px] border border-line p-0.5">
          {(['claude', 'codex'] as const).map((a) => (
            <button key={a} onClick={() => setAgent(a)}
              className={clsx('flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[13px] font-medium', agent === a ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>
              <AgentMark agent={a} size={14} />{agentLabel(a)}
            </button>
          ))}
        </div>
      </div>
      <p className="mb-5 text-[12px] leading-relaxed text-faint">
        {agent === 'claude'
          ? <>사용자 범위(<code>~/.claude.json</code>)의 서버입니다. 새 세션부터 적용됩니다.</>
          : <><code>~/.codex/config.toml</code>의 <code>[mcp_servers]</code>입니다. 새 세션부터 적용됩니다.</>}
      </p>

      <section className="mb-6">
        <h3 className="mb-2 text-[13px] font-semibold text-muted">자주 쓰는 서비스</h3>
        <div className="grid gap-2 sm:grid-cols-2">
          {PRESETS.map((p) => {
            const added = has(p);
            const b = busy === `preset:${p.name}`;
            return (
              <div key={p.name} className="flex items-center gap-2.5 rounded-ctl border border-line px-3 py-2.5">
                <BrandIcon brand={p.name} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium">{p.label}</div>
                  <div className="truncate text-[12px] text-faint">{p.desc}</div>
                  {p.google && <div className="truncate text-[11.5px] text-warn">Google Cloud에서 OAuth 클라이언트 필요</div>}
                </div>
                {added ? <span className="flex shrink-0 items-center gap-1 text-[12px] text-ok"><Check size={13} />추가됨</span> : (
                  <Button size="sm" variant="outline" disabled={!list || b} onClick={() => (p.google ? setGoogle(p) : addPreset(p))}>
                    {b ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}추가
                  </Button>
                )}
              </div>
            );
          })}
        </div>
        <p className="mt-2 text-[12px] leading-relaxed text-faint">추가하면 바로 그 서비스의 로그인 화면으로 이어집니다. 각 서비스의 공식 MCP 서버를 씁니다.</p>
      </section>

      <section>
        <div className="mb-2 flex items-end gap-2">
          <h3 className="text-[13px] font-semibold text-muted">MCP 서버</h3>
          <div className="ml-auto">{!adding && <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus size={13} />직접 추가</Button>}</div>
        </div>
        {adding && (
          <div className="mb-3 space-y-2 rounded-ctl border border-line p-3">
            <div className="flex gap-2">
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="이름 (예: github)" className={clsx(input, 'flex-1')} />
              <div className="inline-flex shrink-0 rounded-[9px] border border-line p-0.5">
                {(['stdio', 'http'] as const).map((t) => (
                  <button key={t} onClick={() => setForm({ ...form, type: t })}
                    className={clsx('rounded-[7px] px-2.5 text-[12.5px] font-medium', form.type === t ? 'bg-tint text-fg' : 'text-faint')}>{t === 'stdio' ? '명령' : 'URL'}</button>
                ))}
              </div>
            </div>
            <input value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} spellCheck={false}
              placeholder={form.type === 'stdio' ? 'npx -y @modelcontextprotocol/server-filesystem ~/work' : 'https://example.com/mcp'} className={clsx(input, 'font-mono')} />
            {form.type === 'stdio' && (
              <textarea value={form.env} onChange={(e) => setForm({ ...form, env: e.target.value })} rows={2} spellCheck={false} placeholder={'환경 변수 (한 줄에 하나, 선택)\nAPI_KEY=...'}
                className="block w-full resize-y rounded-[9px] border border-line bg-bg px-2.5 py-2 font-mono text-[12.5px] outline-none placeholder:text-faint/70 focus:border-line-strong" />
            )}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>취소</Button>
              <Button size="sm" variant="ink" disabled={!form.name.trim() || !form.target.trim() || busy === 'add'} onClick={addCustom}>
                {busy === 'add' && <Loader2 size={13} className="animate-spin" />}추가
              </Button>
            </div>
          </div>
        )}
        {err ? <div className="text-[13px] text-err">{err}</div> : !list ? (
          <div className="flex items-center gap-2 text-[13px] text-faint"><Loader2 size={14} className="animate-spin" />불러오는 중…</div>
        ) : list.length === 0 && !connectors.length ? (
          <div className="rounded-ctl border border-dashed border-line p-6 text-center text-[13px] text-faint">등록된 MCP 서버가 없습니다</div>
        ) : (
          <div className="divide-y divide-line rounded-ctl border border-line">
            {list.map((m) => {
              const l = liveOf(m.name);
              const st = stateOf(agent, m, l, liveLoading);
              const signedIn = m.type !== 'stdio' && (st === 'signed-in' || st === 'connected');
              return (
                <div key={m.name} className="flex items-center gap-3 px-3.5 py-2.5">
                  {brandOf(m.name, m.target) ? <BrandIcon brand={brandOf(m.name, m.target)!} size={24} className={clsx('rounded-[7px]', !m.enabled && 'opacity-50')} />
                    : <Plug size={15} className={clsx('mx-[4.5px]', m.enabled ? 'text-muted' : 'text-faint/60')} />}
                  <div className="min-w-0 flex-1">
                    <div className={clsx('flex items-center gap-1.5 text-[13.5px] font-medium', !m.enabled && 'text-faint')}>
                      <span className="truncate">{m.name}</span>
                      <Badge tone="mute">{m.type}</Badge>
                      <StateBadge s={st} error={l?.error} />
                      {l?.tools != null && st === 'connected' && <span className="text-[11px] font-normal text-faint">도구 {l.tools}개</span>}
                    </div>
                    <div className="truncate font-mono text-[11.5px] text-faint" title={st === 'failed' ? l?.error : m.target}>{m.target}</div>
                  </div>
                  {busy === m.name ? <Loader2 size={14} className="animate-spin text-faint" /> : (
                    <>
                      {st === 'needs-auth' && <Button size="sm" variant="ink" onClick={() => setAuth(m.name)}><LogIn size={13} />인증</Button>}
                      {signedIn && (
                        <button title="인증 해제 (로그아웃)" onClick={() => confirm(`‘${m.name}’의 로그인을 지울까요?`) && act(m.name, () => api(`/api/agent-config/mcp-auth/${agent}/${encodeURIComponent(m.name)}/logout`, { method: 'POST' }))}
                          className="grid size-8 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-fg"><KeyRound size={14} /></button>
                      )}
                      <Switch on={m.enabled} onChange={(v) => act(m.name, () => api(`${base}/${encodeURIComponent(m.name)}`, { method: 'PUT', json: { enabled: v } }))} />
                      <button title="삭제" onClick={() => confirm(`MCP 서버 ‘${m.name}’을(를) 지울까요?`) && act(m.name, () => api(`${base}/${encodeURIComponent(m.name)}`, { method: 'DELETE' }))}
                        className="grid size-8 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-err"><Trash2 size={14} /></button>
                    </>
                  )}
                </div>
              );
            })}
            {connectors.map((c) => (
              <div key={c.name} className="flex items-center gap-3 px-3.5 py-2.5">
                {brandOf(c.name, c.url) ? <BrandIcon brand={brandOf(c.name, c.url)!} size={24} className="rounded-[7px]" /> : <Plug size={15} className="mx-[4.5px] text-muted" />}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[13.5px] font-medium">
                    <span className="truncate">{c.name}</span><Badge tone="mute">claude.ai 커넥터</Badge><StateBadge s={c.status} error={c.error} />
                  </div>
                  <div className="truncate text-[11.5px] text-faint">claude.ai의 설정 → 커넥터에서 관리합니다</div>
                </div>
              </div>
            ))}
          </div>
        )}
        {agent === 'claude' && (
          <div className="mt-2 flex items-center justify-between gap-2">
            <p className="text-[12px] leading-relaxed text-faint">연결 상태는 서버마다 실제로 붙어 보고 알려 줍니다. claude.ai로 로그인했다면 claude.ai에 연결해 둔 커넥터도 함께 보입니다.</p>
            <Button size="sm" variant="ghost" disabled={liveLoading} onClick={loadLive}>{liveLoading ? <Loader2 size={13} className="animate-spin" /> : null}상태 확인</Button>
          </div>
        )}
      </section>

      {google && <GoogleDialog p={google} agent={agent} onClose={() => setGoogle(null)} onAdd={(c) => { const p = google; setGoogle(null); addPreset(p, c); }} />}
      {auth && <AuthDialog agent={agent} name={auth} onClose={(done) => { setAuth(null); load(); if (done) loadLive(); }} />}
    </>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-tint text-[12px] font-semibold text-muted">{n}</span>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 text-[13.5px] font-medium">{title}</div>
        {children}
      </div>
    </div>
  );
}

type Desk = { oauthForward?: (port: number) => Promise<{ ok: boolean; mode?: 'same' | 'ssh'; error?: string }>; oauthUnforward?: (port: number) => Promise<void> };
const desk = () => (window as any).agentdeck as Desk | undefined;

/**
 * sign an MCP server in: open the service's page and allow access. The service sends the browser back to
 * localhost on the server, where the CLI waits: the Mac app forwards that port over SSH so it just finishes;
 * elsewhere (a phone, a URL server) the user pastes the address the browser ended on.
 */
function AuthDialog({ agent, name, onClose }: { agent: AgentKind; name: string; onClose: (done: boolean) => void }) {
  const [flow, setFlow] = useState<McpAuthFlow | null>(null);
  const [err, setErr] = useState('');
  const [cb, setCb] = useState('');
  const [sending, setSending] = useState(false);
  // 'auto': the browser's return reaches the server by itself
  const [route, setRoute] = useState<'auto' | 'paste' | null>(null);
  const [routeNote, setRouteNote] = useState('');
  const [showPaste, setShowPaste] = useState(false);
  const flowRef = useRef<McpAuthFlow | null>(null);
  flowRef.current = flow;

  useEffect(() => {
    let alive = true;
    let forwarded: number | undefined;
    api<McpAuthFlow>(`/api/agent-config/mcp-auth/${agent}/${encodeURIComponent(name)}/login`, { method: 'POST' })
      .then(async (f) => {
        if (!alive) return;
        const d = desk();
        if (f.callbackPort && d?.oauthForward) {
          const r = await d.oauthForward(f.callbackPort).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
          if (r.ok) { if ((r as any).mode === 'ssh') forwarded = f.callbackPort; setRoute('auto'); }
          else { setRoute('paste'); setRouteNote(r.error ?? ''); }
        } else setRoute('paste');
        if (alive) setFlow(f);
      }).catch((e) => alive && setErr(e.message));
    return () => {
      alive = false;
      const f = flowRef.current;
      if (f && !f.done) api(`/api/agent-config/mcp-auth/${f.id}`, { method: 'DELETE' }).catch(() => {});
      // let the CLI answer the browser first
      if (forwarded) { const p = forwarded; setTimeout(() => desk()?.oauthUnforward?.(p), 3000); }
    };
  }, [agent, name]);

  // the browser's return (forwarded, or a browser on the server) finishes it without a paste
  useEffect(() => {
    if (!flow || flow.done || flow.error) return;
    const t = setInterval(() => {
      api<McpAuthFlow>(`/api/agent-config/mcp-auth/${flow.id}`).then(setFlow).catch(() => {});
    }, 1500);
    return () => clearInterval(t);
  }, [flow?.id, flow?.done, flow?.error]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit() {
    if (!flow || !cb.trim()) return;
    setSending(true); setErr('');
    try { setFlow(await api<McpAuthFlow>(`/api/agent-config/mcp-auth/${flow.id}`, { json: { url: cb.trim() } })); }
    catch (e: any) { setErr(e.message); }
    setSending(false);
  }

  const done = !!flow?.done;
  const paste = (
    <>
      <p className="mb-2 text-[12px] leading-relaxed text-faint">
        허용하면 브라우저가 <code>localhost</code> 페이지로 넘어가며 “연결할 수 없음”이 뜹니다. 정상이니, 그때 <b className="font-medium text-muted">주소창의 주소 전체</b>를 복사해 여기에 붙여 넣으세요.
      </p>
      <div className="flex gap-2">
        <input value={cb} onChange={(e) => setCb(e.target.value)} spellCheck={false} placeholder="http://localhost:…/callback?code=…"
          onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} className={clsx(input, 'font-mono')} />
        <Button size="sm" variant="ink" disabled={!cb.trim() || sending} onClick={submit}>{sending && <Loader2 size={13} className="animate-spin" />}완료</Button>
      </div>
    </>
  );
  return (
    <Modal open onClose={() => onClose(done)} title={`${name} 인증 · ${agentLabel(agent)}`}>
      <div className="space-y-5 p-5">
        {done ? (
          <div className="flex flex-col items-center gap-2 py-4 text-center">
            <span className="grid size-10 place-items-center rounded-full bg-ok-soft text-ok"><Check size={20} /></span>
            <div className="text-[15px] font-semibold">인증했습니다</div>
            <div className="text-[13px] text-muted">새로 여는 세션부터 {name}을(를) 쓸 수 있습니다. 브라우저 탭은 닫아도 됩니다.</div>
          </div>
        ) : !flow ? (
          err ? <div className="text-[13px] text-err">{err}</div>
            : <div className="flex items-center gap-2 text-[13px] text-faint"><Loader2 size={14} className="animate-spin" />로그인 주소를 받는 중…</div>
        ) : (
          <>
            <Step n={1} title="로그인 페이지 열기">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="ink" onClick={() => window.open(flow.url, '_blank', 'noopener')}><ExternalLink size={13} />열기</Button>
                <Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(flow.url).then(() => toast('주소를 복사했습니다'))}><Copy size={13} />주소 복사</Button>
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed text-faint">서비스에 로그인하고 접근을 허용해 주세요.</p>
            </Step>
            {route === 'auto' ? (
              <Step n={2} title="허용하면 자동으로 끝납니다">
                <div className="flex items-center gap-2 text-[12.5px] text-muted"><Loader2 size={13} className="animate-spin" />브라우저에서 허용하기를 기다리는 중…</div>
                {showPaste ? <div className="mt-3">{paste}</div> : (
                  <button onClick={() => setShowPaste(true)} className="mt-2 text-[12px] text-faint underline underline-offset-2 hover:text-fg">
                    허용했는데 “연결할 수 없음”이 뜨나요? 주소 붙여 넣기
                  </button>
                )}
              </Step>
            ) : (
              <Step n={2} title="마지막 주소 붙여 넣기">
                {paste}
                {routeNote && <p className="mt-2 text-[11.5px] text-faint">자동 연결을 못 했습니다: {routeNote}</p>}
              </Step>
            )}
            {(err || flow.error) && <div className="rounded-[10px] bg-err/10 px-3 py-2 text-[12.5px] text-err">{err || flow.error}</div>}
          </>
        )}
        <div className="flex justify-end">
          <Button variant={done ? 'ink' : 'ghost'} onClick={() => onClose(done)}>{done ? '닫기' : '취소'}</Button>
        </div>
      </div>
    </Modal>
  );
}

/** Google Workspace MCP servers take no automatic client registration: a client made in Google Cloud is needed */
function GoogleDialog({ p, agent, onClose, onAdd }: { p: Preset; agent: AgentKind; onClose: () => void; onAdd: (c: { id: string; secret: string }) => void }) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  return (
    <Modal open onClose={onClose} title={`${p.label} 추가 · ${agentLabel(agent)}`}>
      <div className="space-y-4 p-5 text-[13px] leading-relaxed text-muted">
        <p>Google의 MCP 서버는 Google Cloud 프로젝트에서 만든 OAuth 클라이언트로 로그인합니다. 처음 한 번만 준비하면 됩니다.</p>
        <ol className="list-decimal space-y-1 pl-5 text-[12.5px]">
          <li>Google Cloud 콘솔에서 프로젝트를 고르고, {p.label} API와 {p.label} MCP 서비스를 사용 설정합니다.</li>
          <li>API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID 만들기에서 유형을 <b className="font-medium text-fg">데스크톱 앱</b>으로 만듭니다.</li>
          <li>만들어진 클라이언트 ID와 비밀번호를 아래에 넣습니다.</li>
        </ol>
        <a href={GOOGLE_GUIDE} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12.5px] text-fg underline underline-offset-2">Google 안내 문서<ExternalLink size={12} /></a>
        <div className="space-y-2">
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder="클라이언트 ID (…apps.googleusercontent.com)" spellCheck={false} className={clsx(input, 'font-mono')} />
          <input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="클라이언트 보안 비밀번호" type="password" spellCheck={false} className={clsx(input, 'font-mono')} />
          <p className="text-[11.5px] text-faint">{agent === 'claude'
            ? '비밀번호는 Claude의 인증 정보 저장소에 들어가고 AgentDeck에는 남지 않습니다.'
            : <>Codex는 비밀번호를 <code>~/.codex/config.toml</code>에 그대로 적습니다. AgentDeck에는 남지 않습니다.</>}</p>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>취소</Button>
          <Button variant="ink" disabled={!id.trim() || !secret.trim()} onClick={() => onAdd({ id: id.trim(), secret: secret.trim() })}>추가하고 로그인</Button>
        </div>
      </div>
    </Modal>
  );
}
