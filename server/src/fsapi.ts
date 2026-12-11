import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface DirEntry { name: string; dir: boolean; git?: boolean; size?: number }

export function expandPath(p: string | undefined, fallback: string): string {
  if (!p) return fallback;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return resolve(p);
}

export function listDir(path: string, includeFiles: boolean, showHidden: boolean) {
  const st = statSync(path);
  if (!st.isDirectory()) throw new Error('not a directory');
  const entries: DirEntry[] = [];
  for (const d of readdirSync(path, { withFileTypes: true })) {
    if (!showHidden && d.name.startsWith('.')) continue;
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) { try { isDir = statSync(join(path, d.name)).isDirectory(); } catch { continue; } }
    if (!isDir && !includeFiles) continue;
    const e: DirEntry = { name: d.name, dir: isDir };
    if (isDir) { try { e.git = existsSync(join(path, d.name, '.git')); } catch { /* ignore */ } }
    else { try { e.size = statSync(join(path, d.name)).size; } catch { /* ignore */ } }
    entries.push(e);
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  const parent = dirname(path);
  return { path, parent: parent !== path ? parent : null, git: existsSync(join(path, '.git')), entries: entries.slice(0, 2000) };
}

export function readText(path: string, max = 512 * 1024) {
  const st = statSync(path);
  if (!st.isFile()) throw new Error('not a file');
  const fd = openSync(path, 'r');
  try {
    const len = Math.min(st.size, max);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, 0);
    const binary = buf.subarray(0, Math.min(len, 8000)).includes(0);
    return { path, size: st.size, truncated: st.size > max, binary, text: binary ? '' : buf.toString('utf8') };
  } finally { closeSync(fd); }
}

function git(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): Promise<string> {
  return new Promise((res, rej) => {
    execFile('git', ['-C', cwd, ...args], { timeout: 15000, maxBuffer }, (err, out, errOut) => {
      if (err) rej(new Error((errOut || err.message).trim())); else res(out);
    });
  });
}

export async function gitStatus(cwd: string) {
  try {
    const top = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
    const branch = (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
    const porcelain = await git(cwd, ['status', '--porcelain=v1', '-uall']);
    const files = porcelain.split('\n').filter(Boolean).map((l) => ({ status: l.slice(0, 2), path: l.slice(3) }));
    let diff = await git(cwd, ['diff', 'HEAD', '--no-color', '--no-ext-diff']).catch(() => git(cwd, ['diff', '--no-color']));
    // show untracked files as additions too (small ones only)
    for (const f of files.filter((f) => f.status === '??').slice(0, 30)) {
      try {
        const r = readText(join(top, f.path), 64 * 1024);
        if (r.binary) continue;
        const lines = r.text.split('\n');
        diff += `diff --git a/${f.path} b/${f.path}\nnew file\n--- /dev/null\n+++ b/${f.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}\n`;
      } catch { /* ignore */ }
    }
    const MAX = 1_500_000;
    return { repo: true, top, branch, files, diff: diff.length > MAX ? diff.slice(0, MAX) + '\n… diff truncated …' : diff };
  } catch (e: any) {
    return { repo: false, error: String(e?.message ?? e), files: [], diff: '' };
  }
}
