// Settings → MCP: the services both agents can use, how each is connected, and the raw MCP server lists.
// A service reaches an agent one of three ways: the account's connectors (claude.ai / ChatGPT apps), the
// service's official MCP server added to the agent's config, or a server added by hand.
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, ExternalLink, KeyRound, Loader2, LogIn, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import type { AccountState, AgentKind, AppEntry, McpAddReq, McpAuthFlow, McpEntry, McpLive } from '../../../shared/types';
import { api, toast } from '../store';
import { AgentMark, Button, Modal, agentLabel } from './ui';
import { BrandIcon, brandOf } from './brands';

type Direct =
  | { kind: 'oauth'; url: string }
  | { kind: 'token'; url: string }
  | { kind: 'slack'; url: string }
  | { kind: 'google'; url: string; api: string };

interface Service {
  id: string; label: string; desc: string;
  /** matches its servers, claude.ai connectors and ChatGPT apps by name or URL */
  re: RegExp;
  direct?: Direct;
  /** agents the official server works with */
  directFor?: AgentKind[];
  /** which way to offer first */
  prefer: 'direct' | 'account';
  /** a ChatGPT app that covers it when it has none of its own */
  coveredBy?: RegExp;
}

const SERVICES: Service[] = [
  { id: 'notion', label: 'Notion', desc: '페이지·데이터베이스 찾기, 읽기, 쓰기', re: /notion/i,
    direct: { kind: 'oauth', url: 'https://mcp.notion.com/mcp' }, prefer: 'direct' },
  { id: 'canva', label: 'Canva', desc: '디자인 만들기·찾기·내보내기', re: /canva/i,
    direct: { kind: 'oauth', url: 'https://mcp.canva.com/mcp' }, prefer: 'direct' },
  { id: 'github', label: 'GitHub', desc: '저장소, 이슈, PR', re: /github/i,
    direct: { kind: 'token', url: 'https://api.githubcopilot.com/mcp/' }, prefer: 'direct' },
  { id: 'slack', label: 'Slack', desc: '채널·메시지 찾기, 보내기', re: /slack/i,
    direct: { kind: 'slack', url: 'https://mcp.slack.com/mcp' }, directFor: ['claude'], prefer: 'account' },
  { id: 'gmail', label: 'Gmail', desc: '메일 찾기·읽기·초안', re: /gmail/i,
    direct: { kind: 'google', url: 'https://gmailmcp.googleapis.com/mcp/v1', api: 'Gmail' }, prefer: 'account' },
  { id: 'google-drive', label: 'Google Drive', desc: '파일 찾기·읽기', re: /google.?drive|drivemcp/i,
    direct: { kind: 'google', url: 'https://drivemcp.googleapis.com/mcp/v1', api: 'Google Drive' }, prefer: 'account' },
  { id: 'google-docs', label: 'Google Docs', desc: '문서 읽기·쓰기', re: /google.?docs|docsmcp/i,
    direct: { kind: 'google', url: 'https://docsmcp.googleapis.com/mcp/v1', api: 'Google Docs' }, prefer: 'account', coveredBy: /google.?drive/i },
  { id: 'linkedin', label: 'LinkedIn', desc: '사람·회사 찾기', re: /linked.?in/i, prefer: 'account' },
];

const SLACK_CLIENT = { id: '1601185624273.8899143856786', port: 3118 };
const GOOGLE_GUIDE = 'https://developers.google.com/workspace/guides/configure-mcp-servers';
const CLAUDE_CONNECTORS = 'https://claude.ai/settings/connectors';
const CHATGPT_APPS = 'https://chatgpt.com/apps';
const GITHUB_TOKEN_NEW = 'https://github.com/settings/personal-access-tokens/new';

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

// ---------- what each agent has ----------

type Status = 'connected' | 'needs-auth' | 'failed' | 'checking' | 'added' | 'disabled';
type Via = 'server' | 'connector' | 'app';
interface Link { via: Via; name: string; status: Status; error?: string; tools?: number; entry?: McpEntry; url?: string }

interface Data {
  lists: Record<AgentKind, McpEntry[] | null>;
  live: Record<AgentKind, McpLive[] | null>;
  liveLoading: Record<AgentKind, boolean>;
  apps: AppEntry[] | null;
  accounts: AccountState[] | null;
}

const RANK: Record<Status, number> = { connected: 5, 'needs-auth': 4, failed: 3, checking: 2, added: 1, disabled: 0 };
const VIA_LABEL: Record<Via, string> = { server: 'MCP 서버', connector: 'claude.ai 커넥터', app: 'ChatGPT 앱' };
const VIA_SHORT: Record<Via, string> = { server: 'MCP 서버', connector: 'claude.ai', app: 'ChatGPT' };

function serverStatus(agent: AgentKind, m: McpEntry, d: Data): { status: Status; live?: McpLive } {
  if (!m.enabled) return { status: 'disabled' };
  const l = d.live[agent]?.find((x) => x.name === m.name);
  if (l) return { status: l.status === 'pending' ? 'checking' : l.status, live: l };
  if (d.liveLoading[agent]) return { status: 'checking' };
  if (agent === 'codex' && m.auth === 'needed') return { status: 'needs-auth' };
  return { status: 'added' };
}

/** the ChatGPT app for a service, or the one that covers it */
function appFor(s: Service, apps: AppEntry[] | null): AppEntry | undefined {
  const own = apps?.filter((a) => s.re.test(a.name));
  if (own?.length) return own.find((a) => a.accessible) ?? own[0];
  return s.coveredBy ? apps?.find((a) => s.coveredBy!.test(a.name) && a.accessible) ?? apps?.find((a) => s.coveredBy!.test(a.name)) : undefined;
}

function linksOf(s: Service, agent: AgentKind, d: Data): Link[] {
  const out: Link[] = [];
  const list = d.lists[agent] ?? [];
  for (const m of list) {
    if (!s.re.test(`${m.name} ${m.target}`)) continue;
    const { status, live } = serverStatus(agent, m, d);
    out.push({ via: 'server', name: m.name, status, error: live?.error, tools: live?.tools, entry: m });
  }
  if (agent === 'claude') {
    for (const c of d.live.claude ?? []) {
      if (c.source !== 'claudeai' || list.some((m) => m.name === c.name) || !s.re.test(`${c.name} ${c.url ?? ''}`)) continue;
      out.push({ via: 'connector', name: c.name, status: c.status === 'pending' ? 'checking' : c.status, error: c.error, tools: c.tools });
    }
  } else {
    const a = appFor(s, d.apps);
    if (a?.accessible) out.push({ via: 'app', name: a.name, status: a.enabled ? 'connected' : 'disabled', url: a.installUrl });
  }
  return out.sort((x, y) => RANK[y.status] - RANK[x.status]);
}

const loadingFor = (agent: AgentKind, d: Data) =>
  !d.lists[agent] || d.liveLoading[agent] || (agent === 'codex' ? !d.apps : !d.live.claude);

function StatusText({ l, short }: { l: Link; short?: boolean }) {
  const via = <span className="text-faint">· {(short ? VIA_SHORT : VIA_LABEL)[l.via]}</span>;
  if (l.status === 'connected') return <><span className="font-medium text-ok">연결됨</span>{via}{l.tools != null && <span className="text-faint">· 도구 {l.tools}개</span>}</>;
  if (l.status === 'needs-auth') return <><span className="font-medium text-warn">인증 필요</span>{via}</>;
  if (l.status === 'failed') return <><span className="font-medium text-err" title={l.error}>연결 실패</span>{via}</>;
  if (l.status === 'checking') return <><Loader2 size={11} className="animate-spin text-faint" /><span className="text-faint">확인 중</span>{via}</>;
  if (l.status === 'disabled') return <><span className="text-faint">꺼짐</span>{via}</>;
  return <><span className="text-muted">추가됨</span>{via}</>;
}

function AgentRow({ s, agent, d, onOpen, onAuth }: { s: Service; agent: AgentKind; d: Data; onOpen: () => void; onAuth: (name: string) => void }) {
  const links = linksOf(s, agent, d);
  const best = links[0];
  const loading = loadingFor(agent, d);
  return (
    <div className="flex h-8 items-center gap-2">
      <AgentMark agent={agent} size={13} />
      <div className="flex min-w-0 flex-1 items-center gap-1 truncate text-[12px]">
        {best ? <StatusText l={best} short />
          : loading ? <><Loader2 size={11} className="animate-spin text-faint" /><span className="text-faint">확인 중</span></>
          : <span className="text-faint">연결 안 됨</span>}
      </div>
      {best?.status === 'needs-auth' && best.via === 'server'
        ? <Button size="sm" variant="ink" className="!h-7" onClick={() => onAuth(best.name)}><LogIn size={12} />인증</Button>
        : <Button size="sm" variant={best ? 'ghost' : 'outline'} className="!h-7" onClick={onOpen}>{best ? '관리' : '연결'}</Button>}
    </div>
  );
}

// ---------- the tab ----------

export function McpTab() {
  const [d, setD] = useState<Data>({ lists: { claude: null, codex: null }, live: { claude: null, codex: null }, liveLoading: { claude: false, codex: false }, apps: null, accounts: null });
  const [errs, setErrs] = useState<Record<AgentKind, string>>({ claude: '', codex: '' });
  const [open, setOpen] = useState<{ s: Service; agent: AgentKind } | null>(null);
  const [auth, setAuth] = useState<{ agent: AgentKind; name: string } | null>(null);
  const gen = useRef({ claude: 0, codex: 0, apps: 0 });
  const patch = (f: (d: Data) => Data) => setD((x) => f(x));

  const loadList = (agent: AgentKind) => api<McpEntry[]>(`/api/agent-config/mcp/${agent}`)
    .then((l) => { patch((x) => ({ ...x, lists: { ...x.lists, [agent]: l } })); setErrs((e) => ({ ...e, [agent]: '' })); })
    .catch((e) => { patch((x) => ({ ...x, lists: { ...x.lists, [agent]: [] } })); setErrs((er) => ({ ...er, [agent]: e.message })); });
  const loadLive = (agent: AgentKind) => {
    const my = ++gen.current[agent];
    patch((x) => ({ ...x, liveLoading: { ...x.liveLoading, [agent]: true } }));
    return api<McpLive[]>(`/api/agent-config/mcp-status/${agent}`)
      .catch(() => [] as McpLive[])
      .then((l) => { if (gen.current[agent] === my) patch((x) => ({ ...x, live: { ...x.live, [agent]: l }, liveLoading: { ...x.liveLoading, [agent]: false } })); });
  };
  const loadApps = (refetch = false) => {
    const my = ++gen.current.apps;
    return api<AppEntry[]>(`/api/agent-config/apps/codex${refetch ? '?refetch=1' : ''}`)
      .catch(() => [] as AppEntry[])
      .then((a) => { if (gen.current.apps === my) patch((x) => ({ ...x, apps: a })); });
  };
  const loadAll = (agent: AgentKind) => Promise.all([loadList(agent), loadLive(agent), agent === 'codex' ? loadApps() : null]);

  useEffect(() => {
    api<AccountState[]>('/api/accounts').then((a) => patch((x) => ({ ...x, accounts: a }))).catch(() => patch((x) => ({ ...x, accounts: [] })));
    loadAll('claude'); loadAll('codex');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const ctx: Ctx = { d, loadList, loadLive, loadApps, startAuth: (agent, name) => setAuth({ agent, name }) };

  return (
    <>
      <section className="mb-7">
        <div className="mb-2 flex items-end gap-2">
          <h3 className="text-[13px] font-semibold text-muted">서비스</h3>
          <button title="다시 확인" onClick={() => { loadAll('claude'); loadAll('codex'); }} disabled={d.liveLoading.claude || d.liveLoading.codex}
            className="ml-auto grid size-7 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-fg disabled:opacity-40">
            <RefreshCw size={13} className={clsx((d.liveLoading.claude || d.liveLoading.codex) && 'animate-spin')} />
          </button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {SERVICES.map((s) => (
            <div key={s.id} className="rounded-ctl border border-line px-3 pb-1.5 pt-2.5">
              <div className="mb-1 flex items-center gap-2.5">
                <BrandIcon brand={s.id} size={30} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium">{s.label}</div>
                  <div className="truncate text-[12px] text-faint">{s.desc}</div>
                </div>
              </div>
              {(['claude', 'codex'] as const).map((a) => (
                <AgentRow key={a} s={s} agent={a} d={d} onOpen={() => setOpen({ s, agent: a })} onAuth={(name) => setAuth({ agent: a, name })} />
              ))}
            </div>
          ))}
        </div>
        <p className="mt-2 text-[12px] leading-relaxed text-faint">
          새로 여는 세션부터 적용됩니다. claude.ai나 ChatGPT 계정에 연결해 둔 서비스는 여기서 따로 설정하지 않아도 그대로 쓰입니다.
        </p>
      </section>

      <ServersSection ctx={ctx} errs={errs} />

      {open && <ConnectDialog s={open.s} agent={open.agent} ctx={ctx} onClose={() => setOpen(null)}
        onAuth={(name) => { const agent = open.agent; setOpen(null); setAuth({ agent, name }); }} />}
      {auth && <AuthDialog agent={auth.agent} name={auth.name} onClose={(done) => { const a = auth.agent; setAuth(null); loadList(a); if (done) loadLive(a); }} />}
    </>
  );
}

interface Ctx {
  d: Data;
  loadList: (a: AgentKind) => Promise<unknown>;
  loadLive: (a: AgentKind) => Promise<unknown>;
  loadApps: (refetch?: boolean) => Promise<unknown>;
  startAuth: (a: AgentKind, name: string) => void;
}

// ---------- connecting one service to one agent ----------

function Method({ title, tag, children }: { title: string; tag?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-ctl border border-line p-3.5">
      <div className="mb-1 flex items-center gap-2 text-[13.5px] font-medium">{title}{tag && <Badge tone="mute">{tag}</Badge>}</div>
      <div className="text-[12.5px] leading-relaxed text-muted">{children}</div>
    </div>
  );
}

function ConnectDialog({ s, agent, ctx, onClose, onAuth }: { s: Service; agent: AgentKind; ctx: Ctx; onClose: () => void; onAuth: (name: string) => void }) {
  const { d } = ctx;
  const links = linksOf(s, agent, d);
  const [busy, setBusy] = useState<string | null>(null);

  async function act(key: string, f: () => Promise<unknown>) {
    setBusy(key);
    try { await f(); } catch (e: any) { toast(e.message, 'error'); }
    setBusy(null);
  }
  /** add the official server; OAuth ones go on to sign in */
  const add = (req: Omit<McpAddReq, 'name' | 'type'>, signIn: boolean) => act('add', async () => {
    const name = d.lists[agent]?.some((m) => m.name === s.id) ? `${s.id}-2` : s.id;
    await api(`/api/agent-config/mcp/${agent}`, { json: { name, type: 'http', ...req } });
    await ctx.loadList(agent);
    if (signIn) onAuth(name);
    else { ctx.loadLive(agent); toast(`${s.label}을(를) 추가했습니다`); }
  });

  const directOk = s.direct && (!s.directFor || s.directFor.includes(agent));
  // a way already in use is not offered again
  const hasAccount = links.some((l) => l.via !== 'server'), hasServer = links.some((l) => l.via === 'server');
  const account = hasAccount ? null : <AccountMethod key="account" s={s} agent={agent} ctx={ctx} recommended={s.prefer === 'account' || !directOk} />;
  const direct = directOk && !hasServer ? <DirectMethod key="direct" s={s} agent={agent} busy={busy === 'add'} add={add} recommended={s.prefer === 'direct'} /> : null;
  const methods = (s.prefer === 'direct' ? [direct, account] : [account, direct]).filter(Boolean);

  return (
    <Modal open onClose={onClose} title={`${s.label} · ${agentLabel(agent)}`}>
      <div className="space-y-5 p-5">
        {links.length > 0 && (
          <section>
            <h4 className="mb-2 text-[12.5px] font-semibold text-muted">지금 연결</h4>
            <div className="divide-y divide-line rounded-ctl border border-line">
              {links.map((l) => (
                <div key={`${l.via}:${l.name}`} className="flex items-center gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1 text-[12.5px]"><StatusText l={l} /></div>
                    <div className="truncate text-[11.5px] text-faint" title={l.error}>{l.status === 'failed' && l.error ? l.error : l.via === 'server' ? l.entry?.target : l.name}</div>
                  </div>
                  {busy === l.name ? <Loader2 size={14} className="animate-spin text-faint" /> : l.via === 'server' ? (
                    <>
                      {(l.status === 'needs-auth' || l.status === 'failed') && l.entry?.type !== 'stdio' && <Button size="sm" variant="ink" onClick={() => onAuth(l.name)}><LogIn size={13} />인증</Button>}
                      <button title="삭제" onClick={() => confirm(`‘${l.name}’ 서버를 지울까요?`) && act(l.name, async () => {
                        await api(`/api/agent-config/mcp/${agent}/${encodeURIComponent(l.name)}`, { method: 'DELETE' });
                        await ctx.loadList(agent); ctx.loadLive(agent);
                      })} className="grid size-8 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-err"><Trash2 size={14} /></button>
                    </>
                  ) : (
                    <a href={l.via === 'connector' ? CLAUDE_CONNECTORS : l.url ?? CHATGPT_APPS} target="_blank" rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 text-[12px] text-muted underline underline-offset-2 hover:text-fg">
                      {l.via === 'connector' ? 'claude.ai에서 관리' : 'ChatGPT에서 관리'}<ExternalLink size={11} />
                    </a>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
        {methods.length > 0 && <section className="space-y-2.5">
          <h4 className="text-[12.5px] font-semibold text-muted">{links.length ? '다른 방법' : '연결 방법'}</h4>
          {methods}
          {!s.direct && (
            <p className="text-[12px] leading-relaxed text-faint">{s.label}은(는) 공식 MCP 서버를 내놓지 않아, 계정에 연결하는 방법만 있습니다.</p>
          )}
          {s.direct && !directOk && (
            <p className="text-[12px] leading-relaxed text-faint">{s.label}의 공식 서버는 {agentLabel(agent)}용 로그인을 열어 두지 않아, 계정에 연결하는 방법만 있습니다.</p>
          )}
        </section>}
        <div className="flex justify-end"><Button variant="ghost" onClick={onClose}>닫기</Button></div>
      </div>
    </Modal>
  );
}

function AccountMethod({ s, agent, ctx, recommended }: { s: Service; agent: AgentKind; ctx: Ctx; recommended: boolean }) {
  const { d } = ctx;
  const [checking, setChecking] = useState(false);
  const acct = d.accounts?.find((a) => a.agent === agent);
  const recheck = async () => {
    setChecking(true);
    await (agent === 'claude' ? ctx.loadLive('claude') : ctx.loadApps(true));
    setChecking(false);
  };
  const again = (
    <Button size="sm" variant="ghost" disabled={checking} onClick={recheck}>
      {checking ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}연결했으면 다시 확인
    </Button>
  );
  if (agent === 'claude') {
    // claude.ai connectors come with a claude.ai subscription sign-in (or its long-lived token), not with API keys
    const ok = !acct || acct.loggedIn === null || (acct.loggedIn && (acct.method === 'claude.ai' || !!acct.method?.startsWith('토큰')));
    return (
      <Method title="claude.ai 커넥터" tag={recommended ? '추천' : undefined}>
        <p>claude.ai 설정의 커넥터에서 {s.label}을(를) 연결하면 이 서버의 Claude도 바로 씁니다. 로그인은 claude.ai 화면에서 끝납니다.</p>
        {!ok && <p className="mt-1 text-warn">Claude가 claude.ai 계정으로 로그인되어 있을 때만 됩니다 (지금: {acct?.loggedIn ? acct.method : '로그인 안 됨'}).</p>}
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => window.open(CLAUDE_CONNECTORS, '_blank', 'noopener')}><ExternalLink size={13} />claude.ai에서 연결</Button>
          {again}
        </div>
      </Method>
    );
  }
  const ok = !acct || acct.loggedIn === null || (acct.loggedIn && acct.method === 'ChatGPT');
  const app = appFor(s, d.apps);
  const covering = app && !s.re.test(app.name);
  return (
    <Method title="ChatGPT 앱" tag={recommended ? '추천' : undefined}>
      <p>ChatGPT에서 {app?.name ?? s.label} 앱을 연결하면 이 서버의 Codex도 바로 씁니다.{covering && ` ${s.label} 파일은 ${app!.name} 앱으로 읽습니다.`}</p>
      {!ok ? <p className="mt-1 text-warn">Codex가 ChatGPT 계정으로 로그인되어 있을 때만 됩니다 (지금: {acct?.loggedIn ? acct.method : '로그인 안 됨'}).</p>
        : d.apps && !app && <p className="mt-1 text-faint">ChatGPT 앱 목록에서 찾지 못했습니다. ChatGPT의 앱 화면에서 찾아 보세요.</p>}
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => window.open(app?.installUrl ?? CHATGPT_APPS, '_blank', 'noopener')}><ExternalLink size={13} />ChatGPT에서 연결</Button>
        {again}
      </div>
    </Method>
  );
}

function DirectMethod({ s, agent, busy, add, recommended }: {
  s: Service; agent: AgentKind; busy: boolean; recommended: boolean;
  add: (req: Omit<McpAddReq, 'name' | 'type'>, signIn: boolean) => Promise<void>;
}) {
  const dr = s.direct!;
  const host = new URL(dr.url).host;
  const tag = recommended ? '추천' : undefined;
  const spin = busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />;
  if (dr.kind === 'oauth' || dr.kind === 'slack') {
    return (
      <Method title="공식 MCP 서버" tag={tag}>
        <p>{host}에 바로 연결합니다. 추가하면 {s.label} 로그인 화면이 열리고, 허용하면 끝납니다.</p>
        {dr.kind === 'slack' && <p className="mt-1 text-faint">Slack이 Claude Code용으로 등록해 둔 클라이언트로 로그인합니다. 회사 워크스페이스는 관리자가 허용해 둬야 할 수 있습니다.</p>}
        <div className="mt-2.5">
          <Button size="sm" variant="ink" disabled={busy} onClick={() => add(dr.kind === 'slack'
            ? { url: dr.url, clientId: SLACK_CLIENT.id, callbackPort: SLACK_CLIENT.port } : { url: dr.url }, true)}>{spin}추가하고 로그인</Button>
        </div>
      </Method>
    );
  }
  if (dr.kind === 'token') return <TokenMethod s={s} agent={agent} busy={busy} add={add} tag={tag} />;
  return <GoogleMethod s={s} agent={agent} busy={busy} add={add} />;
}

function TokenMethod({ s, agent, busy, add, tag }: { s: Service; agent: AgentKind; busy: boolean; tag?: string; add: (req: Omit<McpAddReq, 'name' | 'type'>, signIn: boolean) => Promise<void> }) {
  const [token, setToken] = useState('');
  const [gh, setGh] = useState<{ available: boolean; user?: string } | null>(null);
  useEffect(() => { api<{ available: boolean; user?: string }>('/api/agent-config/gh').then(setGh).catch(() => setGh({ available: false })); }, []);
  const url = s.direct!.url;
  return (
    <Method title="공식 MCP 서버 (토큰)" tag={tag}>
      <p>GitHub의 MCP 서버는 앱 로그인 대신 GitHub 토큰으로 연결합니다.</p>
      {gh?.available && (
        <div className="mt-2.5">
          <Button size="sm" variant="ink" disabled={busy} onClick={() => add({ url, tokenFromGh: true }, false)}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}이 서버의 gh 로그인으로 연결{gh.user ? ` (${gh.user})` : ''}
          </Button>
        </div>
      )}
      <div className="mt-2.5 flex gap-2">
        <input value={token} onChange={(e) => setToken(e.target.value)} type="password" spellCheck={false} placeholder="github_pat_… 또는 ghp_…"
          onKeyDown={(e) => { if (e.key === 'Enter' && token.trim()) add({ url, token: token.trim() }, false); }} className={clsx(input, 'font-mono')} />
        <Button size="sm" variant={gh?.available ? 'outline' : 'ink'} disabled={busy || !token.trim()} onClick={() => add({ url, token: token.trim() }, false)}>추가</Button>
      </div>
      <p className="mt-1.5 text-[11.5px] text-faint">
        <a href={GITHUB_TOKEN_NEW} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-fg">토큰 만들기</a>
        {' '}(쓸 저장소와 권한을 고르세요). 토큰은 {agent === 'claude' ? <code>~/.claude.json</code> : <code>~/.codex/config.toml</code>}에 저장됩니다.
      </p>
    </Method>
  );
}

/** Google Workspace MCP servers take no automatic client registration: a client made in Google Cloud is needed */
function GoogleMethod({ s, agent, busy, add }: { s: Service; agent: AgentKind; busy: boolean; add: (req: Omit<McpAddReq, 'name' | 'type'>, signIn: boolean) => Promise<void> }) {
  const [openForm, setOpenForm] = useState(false);
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const dr = s.direct as Extract<Direct, { kind: 'google' }>;
  return (
    <Method title="Google 공식 MCP 서버" tag="고급">
      <p>Google Cloud 프로젝트에서 OAuth 클라이언트를 직접 만들어야 합니다. 계정 커넥터를 쓸 수 없을 때만 권합니다.</p>
      {!openForm ? (
        <button onClick={() => setOpenForm(true)} className="mt-2 inline-flex items-center gap-1 text-[12px] text-muted underline underline-offset-2 hover:text-fg">
          설정 방법 보기<ChevronDown size={12} />
        </button>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          <ol className="list-decimal space-y-1 pl-5 text-[12px]">
            <li>Google Cloud 콘솔에서 프로젝트를 고르고 {dr.api} API와 {dr.api} MCP 서비스를 사용 설정합니다.</li>
            <li>OAuth 동의 화면을 만들고, 데이터 액세스에 쓸 범위를 추가합니다.</li>
            <li>OAuth 클라이언트 ID를 <b className="font-medium text-fg">데스크톱 앱</b> 유형으로 만들고 “AI 에이전트용 클라이언트”를 켭니다.</li>
            <li>만들어진 클라이언트 ID와 보안 비밀번호를 아래에 넣습니다.</li>
          </ol>
          <a href={GOOGLE_GUIDE} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12px] text-fg underline underline-offset-2">Google 안내 문서<ExternalLink size={11} /></a>
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder="클라이언트 ID (…apps.googleusercontent.com)" spellCheck={false} className={clsx(input, 'font-mono')} />
          <input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="클라이언트 보안 비밀번호" type="password" spellCheck={false} className={clsx(input, 'font-mono')} />
          <p className="text-[11.5px] text-faint">{agent === 'claude'
            ? '비밀번호는 Claude의 인증 정보 저장소에 들어가고 AgentDeck에는 남지 않습니다.'
            : <>Codex는 비밀번호를 <code>~/.codex/config.toml</code>에 적습니다. AgentDeck에는 남지 않습니다.</>}</p>
          <Button size="sm" variant="ink" disabled={busy || !id.trim() || !secret.trim()} onClick={() => add({ url: dr.url, clientId: id.trim(), clientSecret: secret.trim() }, true)}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}추가하고 로그인
          </Button>
        </div>
      )}
    </Method>
  );
}

// ---------- the raw lists ----------

function ServersSection({ ctx, errs }: { ctx: Ctx; errs: Record<AgentKind, string> }) {
  const { d } = ctx;
  const [agent, setAgent] = useState<AgentKind>('claude');
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', type: 'stdio' as 'stdio' | 'http', target: '', env: '' });
  const base = `/api/agent-config/mcp/${agent}`;
  const list = d.lists[agent];

  async function act(key: string, f: () => Promise<unknown>) {
    setBusy(key);
    try { await f(); await ctx.loadList(agent); ctx.loadLive(agent); } catch (e: any) { toast(e.message, 'error'); }
    setBusy(null);
  }
  const addCustom = () => act('add', async () => {
    await api(base, {
      json: {
        name: form.name.trim(), type: form.type,
        ...(form.type === 'stdio' ? { command: form.target.trim() } : { url: form.target.trim() }),
        env: form.env.split('\n').map((x) => x.trim()).filter(Boolean),
      },
    });
    setForm({ name: '', type: 'stdio', target: '', env: '' }); setAdding(false);
  });

  const connectors = agent === 'claude' ? (d.live.claude ?? []).filter((x) => x.source === 'claudeai' && !list?.some((m) => m.name === x.name)) : [];
  const apps = agent === 'codex' ? (d.apps ?? []).filter((a) => a.accessible) : [];
  const empty = list && list.length === 0 && !connectors.length && !apps.length;

  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-[13px] font-semibold text-muted">MCP 서버</h3>
        <div className="ml-2 inline-flex rounded-[9px] border border-line p-0.5">
          {(['claude', 'codex'] as const).map((a) => (
            <button key={a} onClick={() => { setAgent(a); setAdding(false); }}
              className={clsx('flex items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-[12.5px] font-medium', agent === a ? 'bg-tint text-fg' : 'text-faint hover:text-fg')}>
              <AgentMark agent={a} size={12} />{agentLabel(a)}
            </button>
          ))}
        </div>
        <div className="ml-auto">{!adding && <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus size={13} />직접 추가</Button>}</div>
      </div>
      <p className="mb-3 text-[12px] leading-relaxed text-faint">
        {agent === 'claude' ? <>사용자 범위(<code>~/.claude.json</code>)의 서버와 claude.ai 커넥터입니다.</>
          : <><code>~/.codex/config.toml</code>의 <code>[mcp_servers]</code>와 ChatGPT에 연결한 앱입니다.</>}
      </p>
      {adding && (
        <div className="mb-3 space-y-2 rounded-ctl border border-line p-3">
          <div className="flex gap-2">
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="이름 (예: my-tools)" className={clsx(input, 'flex-1')} />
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
      {errs[agent] ? <div className="text-[13px] text-err">{errs[agent]}</div> : !list ? (
        <div className="flex items-center gap-2 text-[13px] text-faint"><Loader2 size={14} className="animate-spin" />불러오는 중…</div>
      ) : empty ? (
        <div className="rounded-ctl border border-dashed border-line p-6 text-center text-[13px] text-faint">등록된 MCP 서버가 없습니다</div>
      ) : (
        <div className="divide-y divide-line rounded-ctl border border-line">
          {list.map((m) => {
            const { status, live } = serverStatus(agent, m, d);
            const brand = brandOf(m.name, m.target);
            const signedIn = m.type !== 'stdio' && status === 'connected' && (agent === 'claude' || m.auth === 'ok');
            return (
              <div key={m.name} className="flex items-center gap-3 px-3.5 py-2.5">
                {brand ? <BrandIcon brand={brand} size={24} className={clsx('rounded-[7px]', !m.enabled && 'opacity-50')} />
                  : <Plug size={15} className={clsx('mx-[4.5px]', m.enabled ? 'text-muted' : 'text-faint/60')} />}
                <div className="min-w-0 flex-1">
                  <div className={clsx('flex items-center gap-1.5 text-[13.5px] font-medium', !m.enabled && 'text-faint')}>
                    <span className="truncate">{m.name}</span>
                    <Badge tone="mute">{m.type}</Badge>
                    <ServerBadge s={status} error={live?.error} />
                    {live?.tools != null && status === 'connected' && <span className="text-[11px] font-normal text-faint">도구 {live.tools}개</span>}
                  </div>
                  <div className="truncate font-mono text-[11.5px] text-faint" title={status === 'failed' ? live?.error : m.target}>{status === 'failed' && live?.error ? live.error : m.target}</div>
                </div>
                {busy === m.name ? <Loader2 size={14} className="animate-spin text-faint" /> : (
                  <>
                    {(status === 'needs-auth' || (status === 'failed' && m.type !== 'stdio')) && <Button size="sm" variant="ink" onClick={() => ctx.startAuth(agent, m.name)}><LogIn size={13} />인증</Button>}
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
            <ExternalRow key={c.name} name={c.name} brand={brandOf(c.name, c.url)} tag="claude.ai 커넥터" href={CLAUDE_CONNECTORS} where="claude.ai의 설정 → 커넥터에서 관리합니다"
              badge={<ServerBadge s={c.status === 'pending' ? 'checking' : c.status} error={c.error} />} />
          ))}
          {apps.map((a) => (
            <ExternalRow key={a.id} name={a.name} brand={brandOf(a.name)} tag="ChatGPT 앱" href={a.installUrl ?? CHATGPT_APPS} where="ChatGPT의 앱 설정에서 관리합니다"
              badge={a.enabled ? <Badge tone="ok">연결됨</Badge> : <Badge tone="mute">꺼짐</Badge>} />
          ))}
        </div>
      )}
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="text-[12px] leading-relaxed text-faint">연결 상태는 서버마다 실제로 붙어 보고 알려 줍니다.</p>
        <Button size="sm" variant="ghost" disabled={d.liveLoading[agent]} onClick={() => ctx.loadLive(agent)}>{d.liveLoading[agent] ? <Loader2 size={13} className="animate-spin" /> : null}상태 확인</Button>
      </div>
    </section>
  );
}

function ServerBadge({ s, error }: { s: Status; error?: string }) {
  if (s === 'connected') return <Badge tone="ok">연결됨</Badge>;
  if (s === 'needs-auth') return <Badge tone="warn">인증 필요</Badge>;
  if (s === 'failed') return <Badge tone="err" title={error}>연결 실패</Badge>;
  if (s === 'checking') return <Badge tone="mute"><Loader2 size={9} className="animate-spin" />확인 중</Badge>;
  return null;
}

function ExternalRow({ name, brand, tag, href, where, badge }: { name: string; brand?: string; tag: string; href: string; where: string; badge: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      {brand ? <BrandIcon brand={brand} size={24} className="rounded-[7px]" /> : <Plug size={15} className="mx-[4.5px] text-muted" />}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[13.5px] font-medium"><span className="truncate">{name}</span><Badge tone="mute">{tag}</Badge>{badge}</div>
        <div className="truncate text-[11.5px] text-faint">{where}</div>
      </div>
      <a href={href} target="_blank" rel="noreferrer" title="열기" className="grid size-8 place-items-center rounded-[8px] text-faint hover:bg-tint hover:text-fg"><ExternalLink size={14} /></a>
    </div>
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

