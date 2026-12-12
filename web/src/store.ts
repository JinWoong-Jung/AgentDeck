import { create } from 'zustand';
import type {
  AgentInfo, AgentUsage, ClientMsg, EventBody, NotifyKind, PermissionChoice, Prefs, ServerMsg, SessionMeta, Team, TimelineEvent,
} from '../../shared/types';

export type LiveEvent = EventBody & { ts?: number };

interface SessionData {
  events: TimelineEvent[];
  /** live deltas keyed by `${kind}:${itemId}` */
  live: Record<string, LiveEvent>;
  loaded: boolean;
}

type Conn = 'connecting' | 'open' | 'closed';

interface State {
  authed: boolean | null;
  conn: Conn;
  sessions: Record<string, SessionMeta>;
  teams: Record<string, Team>;
  data: Record<string, SessionData>;
  usage: AgentUsage[];
  agents: AgentInfo[];
  defaultCwd: string;
  home: string;
  vapidKey: string;
  prefs: Prefs;
  currentId: string | null;
  toast: { text: string; kind: 'info' | 'error' } | null;
}

export const useStore = create<State>(() => ({
  authed: null,
  conn: 'connecting',
  sessions: {},
  teams: {},
  data: {},
  usage: [],
  agents: [],
  defaultCwd: '~',
  home: '',
  vapidKey: '',
  prefs: { defaults: {}, notify: { approval: true, done: true, error: true, team: true, sound: true, quiet: { enabled: false, from: '23:00', to: '08:00' } } },
  currentId: null,
  toast: null,
}));

const set = useStore.setState;
const get = useStore.getState;

// ---------------- REST ----------------
export async function api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const opts: RequestInit = { ...init, credentials: 'same-origin' };
  if (init?.json !== undefined) {
    opts.body = JSON.stringify(init.json);
    opts.headers = { 'content-type': 'application/json', ...(init.headers ?? {}) };
    opts.method = init.method ?? 'POST';
  }
  const r = await fetch(path, opts);
  if (r.status === 401) { set({ authed: false }); throw new Error('로그인이 필요합니다'); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return body as T;
}

export function toast(text: string, kind: 'info' | 'error' = 'info') {
  set({ toast: { text, kind } });
  setTimeout(() => { if (get().toast?.text === text) set({ toast: null }); }, kind === 'error' ? 6000 : 3000);
}

export async function boot() {
  try {
    const me = await api<{ defaultCwd: string; home: string; vapidKey: string }>('/api/me');
    set({ authed: true, defaultCwd: me.defaultCwd, home: me.home, vapidKey: me.vapidKey });
    connect();
    loadAgents();
    api<Prefs>('/api/prefs').then((prefs) => set({ prefs })).catch(() => {});
  } catch {
    set({ authed: false });
  }
}

export async function loadAgents() {
  try { set({ agents: await api<AgentInfo[]>('/api/agents') }); } catch { /* shown as unavailable */ }
}

export async function login(token: string) {
  await api('/api/login', { json: { token } });
  await boot();
}

// ---------------- WebSocket ----------------
let ws: WebSocket | null = null;
let retry = 0;
let pingTimer: number | undefined;
const subscribed = new Set<string>();

function wsSend(msg: ClientMsg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
export const send = wsSend;

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  set({ conn: 'connecting' });
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => {
    retry = 0;
    set({ conn: 'open' });
    // re-subscribe, asking only for what we have not seen
    for (const id of subscribed) {
      const evs = get().data[id]?.events;
      wsSend({ t: 'subscribe', sessionId: id, afterSeq: evs?.length ? evs[evs.length - 1].seq : 0 });
    }
    reportFocus();
    clearInterval(pingTimer);
    pingTimer = window.setInterval(() => wsSend({ t: 'ping' }), 25000);
  };
  sock.onmessage = (e) => onServer(JSON.parse(e.data));
  sock.onclose = (e) => {
    clearInterval(pingTimer);
    if (ws !== sock) return;
    ws = null;
    set({ conn: 'closed' });
    if (e.code === 1008 || e.code === 4401) { set({ authed: false }); return; }
    const delay = Math.min(10000, 500 * 2 ** retry++);
    setTimeout(() => {
      // a 401 on upgrade shows up as a close; check auth before hammering
      api('/api/me').then(connect).catch(() => {});
    }, delay);
  };
}

// reconnect quickly when the phone wakes the tab up
document.addEventListener('visibilitychange', () => {
  reportFocus();
  if (document.visibilityState === 'visible' && get().authed && (!ws || ws.readyState === WebSocket.CLOSED)) { retry = 0; connect(); }
});
window.addEventListener('online', () => { if (get().authed) { retry = 0; connect(); } });

export function reportFocus() {
  wsSend({ t: 'focus', sessionId: get().currentId, visible: document.visibilityState === 'visible' });
}

function onServer(msg: ServerMsg) {
  switch (msg.t) {
    case 'hello': {
      const sessions: Record<string, SessionMeta> = {};
      for (const s of msg.sessions) sessions[s.id] = s;
      const teams: Record<string, Team> = {};
      for (const t of msg.teams ?? []) teams[t.id] = t;
      set({ sessions, teams });
      break;
    }
    case 'team':
      set((s) => ({ teams: { ...s.teams, [msg.team.id]: msg.team } }));
      break;
    case 'team_removed':
      set((s) => {
        const teams = { ...s.teams }; delete teams[msg.teamId];
        return { teams };
      });
      break;
    case 'usage':
      set({ usage: msg.usage });
      break;
    case 'session':
      desktopNotify(get().sessions[msg.session.id], msg.session);
      set((s) => ({ sessions: { ...s.sessions, [msg.session.id]: msg.session } }));
      break;
    case 'session_removed':
      set((s) => {
        const sessions = { ...s.sessions }; delete sessions[msg.sessionId];
        return { sessions };
      });
      break;
    case 'history': {
      set((s) => {
        const prev = msg.reset ? undefined : s.data[msg.sessionId];
        const have = new Set(prev?.events.map((e) => e.seq));
        const events = [...(prev?.events ?? []), ...msg.events.filter((e) => !have.has(e.seq))].sort((a, b) => a.seq - b.seq);
        const live: Record<string, LiveEvent> = {};
        for (const l of msg.live) if ('itemId' in l) live[`${l.kind}:${(l as any).itemId}`] = l;
        return { data: { ...s.data, [msg.sessionId]: { events, live, loaded: true } } };
      });
      break;
    }
    case 'event':
      applyEvent(msg.sessionId, msg.event);
      break;
    case 'error':
      toast(msg.message, 'error');
      break;
  }
}

export async function savePrefs(patch: Partial<Prefs>) {
  const prefs = await api<Prefs>('/api/prefs', { method: 'PUT', json: patch });
  set({ prefs });
  return prefs;
}

function inQuiet(from: string, to: string) {
  const m = (x: string) => { const [h, mm] = x.split(':').map((v) => parseInt(v, 10) || 0); return h * 60 + mm; };
  const d = new Date(), t = d.getHours() * 60 + d.getMinutes(), a = m(from), b = m(to);
  return a === b ? false : a < b ? t >= a && t < b : t >= a || t < b;
}

/** whether this device should show a notification of this kind right now */
export function notifyAllowed(kind: NotifyKind) {
  const n = get().prefs.notify;
  return !!n[kind] && !(n.quiet.enabled && inQuiet(n.quiet.from, n.quiet.to));
}

// In the Mac app there is no service worker push, so use plain notifications.
const isDesktop = !!(window as any).agentdeck?.desktop;
function desktopNotify(prev: SessionMeta | undefined, next: SessionMeta) {
  if (!isDesktop || !prev || typeof Notification === 'undefined') return;
  const watching = document.visibilityState === 'visible' && document.hasFocus() && get().currentId === next.id;
  if (watching) return;
  let body = '', kind: NotifyKind = 'done';
  const inTeam = Object.values(get().teams).some((t) => t.leadId !== next.id && t.members.some((m) => m.sessionId === next.id));
  if (next.pending > prev.pending) { body = '승인이 필요해요'; kind = 'approval'; }
  else if (prev.state === 'running' && next.state === 'idle') { body = '작업을 마쳤어요'; kind = inTeam ? 'team' : 'done'; }
  else if (prev.state !== 'error' && next.state === 'error') { body = '오류로 멈췄어요'; kind = 'error'; }
  if (!body || !notifyAllowed(kind)) return;
  const show = () => {
    const n = new Notification(next.title || 'AgentDeck', { body, tag: next.id, silent: !get().prefs.notify.sound });
    n.onclick = () => { window.focus(); goSession(next.id); };
  };
  if (Notification.permission === 'granted') show();
  else if (Notification.permission === 'default') Notification.requestPermission().then((p) => p === 'granted' && show());
}

function applyEvent(sid: string, ev: LiveEvent & { seq?: number }) {
  set((s) => {
    const d = s.data[sid] ?? { events: [], live: {}, loaded: false };
    let { events, live } = d;
    if (ev.kind === 'assistant_delta' || ev.kind === 'reasoning_delta' || ev.kind === 'tool_output_delta') {
      const key = `${ev.kind}:${ev.itemId}`;
      const prev = live[key] as any;
      live = { ...live, [key]: prev ? { ...prev, text: prev.text + ev.text } : ev };
    } else if (ev.seq != null) {
      if (events.length && events[events.length - 1].seq >= ev.seq) return {};
      events = [...events, ev as TimelineEvent];
      if (ev.kind === 'assistant_message') live = omit(live, `assistant_delta:${ev.itemId}`);
      else if (ev.kind === 'reasoning') live = omit(live, `reasoning_delta:${ev.itemId}`);
      else if (ev.kind === 'tool_end') live = omit(live, `tool_output_delta:${ev.itemId}`);
      else if (ev.kind === 'turn_end') live = {};
    }
    return { data: { ...s.data, [sid]: { ...d, events, live } } };
  });
}

function omit<T extends Record<string, unknown>>(o: T, k: string): T {
  if (!(k in o)) return o;
  const c = { ...o }; delete c[k]; return c;
}

function subscribe(id: string) {
  if (subscribed.has(id)) return;
  subscribed.add(id);
  const evs = get().data[id]?.events;
  wsSend({ t: 'subscribe', sessionId: id, afterSeq: evs?.length ? evs[evs.length - 1].seq : 0 });
}

/** extra subscriptions (e.g. the team view follows every member) */
const watched = new Map<string, number>();
export function watchSessions(ids: string[]): () => void {
  for (const id of ids) { watched.set(id, (watched.get(id) ?? 0) + 1); subscribe(id); }
  return () => {
    for (const id of ids) {
      const n = (watched.get(id) ?? 1) - 1;
      if (n > 0) { watched.set(id, n); continue; }
      watched.delete(id);
      if (id !== get().currentId && subscribed.delete(id)) wsSend({ t: 'unsubscribe', sessionId: id });
    }
  };
}

export function openSession(id: string | null) {
  const prev = get().currentId;
  if (prev && prev !== id && !watched.has(prev)) { wsSend({ t: 'unsubscribe', sessionId: prev }); subscribed.delete(prev); }
  set({ currentId: id });
  if (id) {
    subscribe(id);
    if (get().sessions[id]?.unread) wsSend({ t: 'mark_read', sessionId: id });
  }
  reportFocus();
}

// ---------------- actions ----------------
export const actions = {
  send(sessionId: string, text: string, images: string[] = []) { wsSend({ t: 'send', sessionId, text, images }); },
  interrupt(sessionId: string) { wsSend({ t: 'interrupt', sessionId }); },
  permission(sessionId: string, reqId: string, choice: PermissionChoice, extra?: { message?: string; answers?: Record<string, string[]>; nextMode?: string }) {
    wsSend({ t: 'permission', sessionId, reqId, choice, ...extra });
  },
  setMode(sessionId: string, mode: string) { wsSend({ t: 'set_mode', sessionId, mode }); },
  setModel(sessionId: string, model: string) { wsSend({ t: 'set_model', sessionId, model }); },
  setEffort(sessionId: string, effort: string) { wsSend({ t: 'set_effort', sessionId, effort }); },
  markRead(sessionId: string) { wsSend({ t: 'mark_read', sessionId }); },
  async rename(id: string, title: string) { await api(`/api/sessions/${id}`, { method: 'PATCH', json: { title } }); },
  async pin(id: string, pinned: boolean) { await api(`/api/sessions/${id}`, { method: 'PATCH', json: { pinned } }); },
  async markUnread(id: string) { await api(`/api/sessions/${id}`, { method: 'PATCH', json: { unread: true } }); },
  async archive(id: string, archived: boolean) { await api(`/api/sessions/${id}`, { method: 'PATCH', json: { archived } }); },
  async remove(id: string) { await api(`/api/sessions/${id}`, { method: 'DELETE' }); },
  async forward(from: string, to: string) { await api(`/api/sessions/${from}/forward`, { json: { to } }); },
  async reload(id: string) { await api(`/api/sessions/${id}/reload`, { json: {} }); },
  // teams
  async createTeam(p: { name?: string; goal?: string; leadId?: string | null }) { return api<Team>('/api/teams', { json: p }); },
  async updateTeam(id: string, p: { name?: string; goal?: string; leadId?: string | null }) { return api<Team>(`/api/teams/${id}`, { method: 'PATCH', json: p }); },
  async removeTeam(id: string) { await api(`/api/teams/${id}`, { method: 'DELETE' }); },
  async setMember(teamId: string, sessionId: string, p: { role?: string; task?: string; start?: boolean; parentId?: string | null }) {
    return api<Team>(`/api/teams/${teamId}/members/${sessionId}`, { method: 'PUT', json: p });
  },
  async removeMember(teamId: string, sessionId: string) { return api<Team>(`/api/teams/${teamId}/members/${sessionId}`, { method: 'DELETE' }); },
};

/** the team a session is in, and whether it leads it */
export function teamOf(teams: Record<string, Team>, sessionId: string): { team: Team; lead: boolean; role?: string } | null {
  for (const t of Object.values(teams)) {
    if (t.leadId === sessionId) return { team: t, lead: true };
    const m = t.members.find((x) => x.sessionId === sessionId);
    if (m) return { team: t, lead: false, role: m.role };
  }
  return null;
}

// ---------------- plan usage ----------------
let usageTimer: number | undefined;
export async function refreshUsage() {
  try { set({ usage: await api<AgentUsage[]>('/api/usage') }); } catch { /* keep the last numbers */ }
}
export function startUsagePolling() {
  if (usageTimer) return;
  refreshUsage();
  usageTimer = window.setInterval(() => { if (document.visibilityState === 'visible') refreshUsage(); }, 60_000);
  document.addEventListener('visibilitychange', () => {
    const last = get().usage[0]?.updatedAt ?? 0;
    if (document.visibilityState === 'visible' && Date.now() - last > 60_000) refreshUsage();
  });
}

export async function uploadImage(file: File | Blob): Promise<string> {
  const r = await fetch('/api/upload', { method: 'POST', body: file, headers: { 'content-type': file.type }, credentials: 'same-origin' });
  const b = await r.json();
  if (!r.ok) throw new Error(b?.error ?? 'upload failed');
  return b.id;
}

// ---------------- push notifications ----------------
function urlB64ToUint8Array(base64: string) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export async function registerSW() {
  if (!('serviceWorker' in navigator)) return null;
  try { return await navigator.serviceWorker.register('/sw.js'); } catch { return null; }
}

export async function pushState(): Promise<'unsupported' | 'denied' | 'on' | 'off'> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.isSecureContext) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  return sub ? 'on' : 'off';
}

export async function enablePush() {
  const reg = (await navigator.serviceWorker.getRegistration()) ?? (await registerSW());
  if (!reg) throw new Error('서비스 워커를 등록할 수 없습니다');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('알림 권한이 거부되었습니다');
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(get().vapidKey) });
  await api('/api/push/subscribe', { json: sub.toJSON() });
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) { await api('/api/push/unsubscribe', { json: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
}

/** navigate to a session from anywhere (App listens to popstate) */
export function goSession(id: string) {
  if (location.pathname !== `/s/${id}`) history.pushState(null, '', `/s/${id}`);
  dispatchEvent(new PopStateEvent('popstate'));
}

export function goTeam(id: string) {
  if (location.pathname !== `/t/${id}`) history.pushState(null, '', `/t/${id}`);
  dispatchEvent(new PopStateEvent('popstate'));
}
