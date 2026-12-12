// The last lines the server printed, for Settings → 서버 (works however the server was started).
const MAX = 600;
const lines: string[] = [];

function keep(level: string, args: unknown[]) {
  const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack ?? a.message : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
  const ts = new Date().toISOString().replace('T', ' ').slice(5, 19);
  for (const l of text.split('\n')) lines.push(`${ts} ${level === 'error' ? 'E ' : level === 'warn' ? 'W ' : ''}${l}`);
  if (lines.length > MAX) lines.splice(0, lines.length - MAX);
}

export function captureConsole() {
  for (const level of ['log', 'warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => { keep(level, args); orig(...args); };
  }
}

/** the token is masked: the log is shown on screen */
export function recentLog(n = 300): string[] { return lines.slice(-n).map((l) => l.replace(/token=[\w-]{6,}/g, 'token=••••••')); }
