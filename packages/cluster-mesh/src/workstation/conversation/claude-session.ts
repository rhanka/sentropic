/**
 * Find the transcript of one running Claude Code process.
 *
 * Claude Code keeps `sessions/<pid>.json` for each interactive process and
 * appends to `projects/<folder>/<session>.jsonl`. It does not keep that file
 * open, so the process table cannot name it. The link is therefore: the process
 * of the shared terminal, the record that process wrote about itself, then the
 * file of that exact session. Any doubt answers null.
 */
import { readFile, stat, readlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { identifyFile, readRange, withFile, type FileIdentity } from './transcript-file.js';

export interface ClaudeSession {
  readonly pid: number;
  readonly cwd: string;
  readonly procStart: string;
  readonly sessionId: string;
  readonly name?: string;
  /** As Claude Code writes it: idle, busy, waiting or shell. */
  readonly status: string;
  /** Null until the first message is written. */
  readonly transcript: FileIdentity | null;
}

export interface ClaudeSessionOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly proc?: string;
}

const SESSION_ID = /^[a-z0-9][a-z0-9-]{7,63}$/i;
const MAX_DESCENDANTS = 64;

async function text(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8'); } catch { return null; }
}

/** Field 22 of `/proc/<pid>/stat`: with the pid, it names one process for the whole boot. */
async function startTicks(proc: string, pid: number): Promise<string | null> {
  const raw = await text(join(proc, String(pid), 'stat'));
  return raw?.slice(raw.lastIndexOf(')') + 2).split(' ')[19] ?? null;
}

async function children(proc: string, pid: number): Promise<number[]> {
  const raw = await text(join(proc, String(pid), 'task', String(pid), 'children'));
  return (raw ?? '').split(' ').map(Number).filter(child => Number.isSafeInteger(child) && child > 1);
}

/** `CLAUDE_CONFIG_DIR` of the process itself: a launcher can give each session its own. */
async function configDir(proc: string, pid: number, env: ClaudeSessionOptions['env']): Promise<string | null> {
  const raw = await text(join(proc, String(pid), 'environ'));
  const own = raw?.split('\0').find(item => item.startsWith('CLAUDE_CONFIG_DIR='))?.slice(18);
  const dir = own || env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, '.claude') : '');
  return isAbsolute(dir) ? dir : null;
}

/** Only the session's own directory is an authority. Never guess from siblings. */
async function metadata(path: string): Promise<Record<string, unknown> | null> {
  const file = await identifyFile(path);
  if (!file) return null;
  return withFile(file, async (handle, size) => {
    if (size === 0 || size > 64 * 1024) return null;
    const value = JSON.parse((await readRange(handle, 0, size)).toString('utf8'));
    return value && typeof value === 'object' ? value : null;
  });
}

async function sessionOf(pid: number, options: ClaudeSessionOptions): Promise<ClaudeSession | null> {
  const proc = options.proc ?? '/proc';
  const processDir = join(proc, String(pid));
  if ((await stat(processDir)).uid !== process.getuid?.()) return null;
  const config = await configDir(proc, pid, options.env);
  const ticks = await startTicks(proc, pid);
  if (!config || !ticks || !/^\d+$/.test(ticks)) return null;
  const record = await metadata(join(config, 'sessions', `${pid}.json`));
  if (!record) return null;
  const { sessionId, cwd, name } = record;
  if (record.pid !== pid || record.procStart !== ticks || typeof sessionId !== 'string' ||
      !SESSION_ID.test(sessionId) || typeof cwd !== 'string' || !isAbsolute(cwd) ||
      await readlink(join(processDir, 'cwd')) !== cwd || record.agentId || record.isSidechain) return null;
  const folder = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const transcript = await identifyFile(join(config, 'projects', folder, `${sessionId}.jsonl`));
  if (await startTicks(proc, pid) !== ticks) return null;
  return { pid, sessionId, cwd, procStart: ticks, transcript, status: typeof record.status === 'string' ? record.status : '',
    ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}) };
}

/**
 * The session of the process that the terminal host started. A launcher may sit
 * between them: the nearest generation that holds a session decides, and two
 * sessions in the same generation are a doubt.
 */
export async function findClaudeSession(pid: number, options: ClaudeSessionOptions): Promise<ClaudeSession | null> {
  const proc = options.proc ?? '/proc';
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const rootStart = await startTicks(proc, pid);
    if (!rootStart) return null;
    let generation = [pid];
    for (let seen = 0; generation.length > 0;) {
      seen += generation.length;
      if (seen > MAX_DESCENDANTS) return null;
      const sessions = (await Promise.all(generation.map(item => sessionOf(item, options)))).filter(item => item !== null);
      if (sessions.length > 0) return sessions.length === 1 && await startTicks(proc, pid) === rootStart ? sessions[0]! : null;
      generation = (await Promise.all(generation.map(item => children(proc, item)))).flat();
    }
  } catch { return null; }
  return null;
}
