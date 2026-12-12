// Where the plan's usage went: reads the CLIs' own transcripts on this server and adds up every model
// request in a time window, per session. Reads files only; nothing is sent to a model.
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { SessionMeta, UsageReport, UsageRequest, UsageSession, UsageTokens } from '../../shared/types.js';

const zero = (): UsageTokens => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
const add = (a: UsageTokens, b: UsageTokens) => { a.input += b.input; a.cacheWrite += b.cacheWrite; a.cacheRead += b.cacheRead; a.output += b.output; };

/** relative prices: what one token of each kind costs next to a fresh input token */
function weigh(t: UsageTokens, write1h = 0): number {
  return t.input + (t.cacheWrite - write1h) * 1.25 + write1h * 2 + t.cacheRead * 0.1 + t.output * 5;
}

/** a message another agent sent (AgentDeck marks them), not one the user typed */
const TEAM_RE = /^\[(?:메인 에이전트|상위 에이전트|서브에이전트) '|^\['[^']+'에서 온 메시지\]|^\[[^\]\n]{1,80} (?:보고|결과)(?: · [^\]]*)?\]|^\[[^\]\n]{1,80}의 결과\]/;

function* walk(dir: string, since: number, depth = 0): Generator<string> {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = join(dir, n);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) { if (depth < 6) yield* walk(p, since, depth + 1); }
    else if (n.endsWith('.jsonl') && st.mtimeMs >= since) yield p;
  }
}

async function lines(file: string, on: (o: any) => void) {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line.length > 20_000_000) continue;
    try { on(JSON.parse(line)); } catch { /* a partial last line */ }
  }
}

function textOf(content: any): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some((c) => c?.type === 'tool_result')) return null;
  const t = content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
  return t || null;
}

export async function usageReport(hours: number, metas: SessionMeta[]): Promise<UsageReport> {
  const until = Date.now();
  const since = until - hours * 3600_000;
  const byAgentId = new Map(metas.filter((m) => m.agentSessionId).map((m) => [m.agentSessionId!, m]));
  const sessions = new Map<string, UsageSession>();
  const requests: UsageRequest[] = [];
  let files = 0;

  const sessionFor = (agent: 'claude' | 'codex', id: string, cwd?: string, firstText?: string): UsageSession => {
    const key = `${agent}:${id}`;
    let s = sessions.get(key);
    if (!s) {
      const m = byAgentId.get(id);
      s = {
        agent, id, deckId: m?.id, title: m?.title || firstText?.slice(0, 60) || id.slice(0, 8), cwd: m?.cwd ?? cwd,
        requests: 0, turns: { user: 0, team: 0 }, tokens: zero(), weight: 0, rebuilds: 0, peakContext: 0, models: [], firstAt: Infinity, lastAt: 0,
      };
      sessions.set(key, s);
    }
    return s;
  };
  const count = (s: UsageSession, at: number, t: UsageTokens, w: number, model: string | undefined, trigger: UsageRequest['trigger']) => {
    s.requests++; add(s.tokens, t); s.weight += w;
    const ctx = t.input + t.cacheRead + t.cacheWrite;
    s.peakContext = Math.max(s.peakContext, ctx);
    if (t.cacheWrite >= 50_000) s.rebuilds++;
    if (model && !s.models.includes(model)) s.models.push(model);
    s.firstAt = Math.min(s.firstAt, at); s.lastAt = Math.max(s.lastAt, at);
    requests.push({ agent: s.agent, session: s.id, title: s.title, at, model, trigger, tokens: t, weight: w, context: ctx });
  };

  // ---- Claude: ~/.claude/projects/<folder>/<session>.jsonl, sub-agents under <session>/subagents/
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  for (const file of walk(join(claudeHome, 'projects'), since)) {
    files++;
    const sub = basename(dirname(file)) === 'subagents';
    const msgs = new Map<string, { at: number; t: UsageTokens; w1h: number; model?: string; sid: string; trigger: UsageRequest['trigger']; cwd?: string }>();
    let trigger: UsageRequest['trigger'] = sub ? 'subagent' : 'user';
    let firstText: string | undefined;
    await lines(file, (o) => {
      if (o.type === 'user' && !o.isMeta && !sub) {
        const text = textOf(o.message?.content);
        if (text != null && !/^<(command|local-command|system-reminder)/.test(text)) {
          firstText ??= text.replace(/\s+/g, ' ');
          trigger = TEAM_RE.test(text) ? 'team' : 'user';
          const at = Date.parse(o.timestamp);
          if (at >= since && o.sessionId) {
            const s = sessionFor('claude', o.sessionId, o.cwd, firstText);
            s.turns[trigger === 'team' ? 'team' : 'user']++;
          }
        }
        return;
      }
      if (o.type !== 'assistant') return;
      const u = o.message?.usage;
      const at = Date.parse(o.timestamp);
      if (!u || !(at >= since) || !o.sessionId) return;
      // one request is written as several lines (one per content block); keep its last usage
      const key = o.requestId || o.message?.id || o.uuid;
      const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      msgs.set(key, {
        at, sid: o.sessionId, model: o.message?.model, trigger, cwd: o.cwd, w1h,
        t: { input: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 },
      });
    });
    for (const r of msgs.values()) {
      if (r.model === '<synthetic>') continue;
      count(sessionFor('claude', r.sid, r.cwd, firstText), r.at, r.t, weigh(r.t, r.w1h), r.model, r.trigger);
    }
  }

  // ---- Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl; token_count carries running totals
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  for (const file of walk(join(codexHome, 'sessions'), since)) {
    files++;
    let sid = basename(file, '.jsonl'), cwd: string | undefined, model: string | undefined, firstText: string | undefined;
    let trigger: UsageRequest['trigger'] = 'user';
    let prev: UsageTokens | null = null;
    const rows: { at: number; t: UsageTokens; trigger: UsageRequest['trigger'] }[] = [];
    const turnAts: { at: number; team: boolean }[] = [];
    await lines(file, (o) => {
      const p = o.payload ?? {};
      if (o.type === 'session_meta') { sid = p.id ?? sid; cwd = p.cwd; return; }
      if (o.type === 'turn_context') { model = p.model ?? model; return; }
      if (o.type !== 'event_msg') return;
      const at = Date.parse(o.timestamp);
      if (p.type === 'user_message' && typeof p.message === 'string') {
        firstText ??= p.message.replace(/\s+/g, ' ');
        trigger = TEAM_RE.test(p.message) ? 'team' : 'user';
        if (at >= since) turnAts.push({ at, team: trigger === 'team' });
        return;
      }
      if (p.type !== 'token_count' || !p.info?.total_token_usage) return;
      const tot = p.info.total_token_usage;
      const cur: UsageTokens = { input: (tot.input_tokens ?? 0) - (tot.cached_input_tokens ?? 0), cacheWrite: 0, cacheRead: tot.cached_input_tokens ?? 0, output: tot.output_tokens ?? 0 };
      // the same totals are repeated (e.g. with rate limit updates): only growth is a new request
      if (prev && cur.input === prev.input && cur.cacheRead === prev.cacheRead && cur.output === prev.output) return;
      const d: UsageTokens = prev
        ? { input: Math.max(0, cur.input - prev.input), cacheWrite: 0, cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead), output: Math.max(0, cur.output - prev.output) }
        : cur;
      prev = cur;
      if (at >= since) rows.push({ at, t: d, trigger });
    });
    if (!rows.length && !turnAts.length) continue;
    const s = sessionFor('codex', sid, cwd, firstText);
    for (const t of turnAts) s.turns[t.team ? 'team' : 'user']++;
    for (const r of rows) count(s, r.at, r.t, weigh(r.t), model, r.trigger);
  }

  const list = [...sessions.values()].filter((s) => s.requests || s.turns.user || s.turns.team).sort((a, b) => b.weight - a.weight);
  const totals = { claude: { tokens: zero(), weight: 0, requests: 0 }, codex: { tokens: zero(), weight: 0, requests: 0 } };
  for (const s of list) { add(totals[s.agent].tokens, s.tokens); totals[s.agent].weight += s.weight; totals[s.agent].requests += s.requests; }
  for (const s of list) if (s.firstAt === Infinity) s.firstAt = 0;
  return { since, until, hours, sessions: list, top: requests.sort((a, b) => b.weight - a.weight).slice(0, 15), totals, files };
}

export const usageAvailable = () => existsSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'));
