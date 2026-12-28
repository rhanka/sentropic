/**
 * Find the transcript of one running Claude Code process.
 *
 * Claude Code keeps `sessions/<pid>.json` for each interactive process and
 * appends to `projects/<folder>/<session>.jsonl`. It does not keep that file
 * open, so the process table cannot name it. The link is therefore: the process
 * of the shared terminal, the record that process wrote about itself, then the
 * file of that exact session. Only a confirmed stop or refusal ends a watch
 * immediately. A status row being rewritten is retried separately from absence.
 */
import { readFile, stat, readlink } from 'node:fs/promises';
import { localOrigin } from './pane-gateway.js';
import { isAbsolute, join } from 'node:path';
import { identifyFile, readRange, sourceStop, SourceStopped, withFile, type FileIdentity } from './transcript-file.js';
import type { Root } from './adapters/contract.js';

export interface ClaudeSession {
  readonly pid: number;
  readonly cwd: string;
  readonly procStart: string;
  readonly seatDir?: string;
  readonly externalQuota?: boolean;
  readonly route?: { client: string; base: string };
  readonly sessionId: string;
  readonly name?: string;
  readonly nameSource?: 'user' | 'auto';
  /** As Claude Code writes it: idle, busy, waiting or shell. */
  readonly status: string;
  readonly statusUpdatedAt?: number;
  readonly waitingFor?: string;
  /** Null until the first message is written. */
  readonly transcript: FileIdentity | null;
}

/** Local provenance only. Never retain a display name or hook content as identity. */
export type ClaudeSource = Pick<ClaudeSession, 'pid' | 'procStart' | 'sessionId' | 'cwd' | 'transcript'>;

export function claudeSource({ pid, procStart, sessionId, cwd, transcript }: ClaudeSession): ClaudeSource {
  return { pid, procStart, sessionId, cwd, transcript };
}

export function sameClaudeSource(a: ClaudeSource, b: ClaudeSource): boolean {
  return a.pid === b.pid && a.procStart === b.procStart && a.sessionId === b.sessionId && a.cwd === b.cwd &&
    a.transcript?.path === b.transcript?.path && a.transcript?.dev === b.transcript?.dev &&
    a.transcript?.ino === b.transcript?.ino && a.transcript?.birthtimeNs === b.transcript?.birthtimeNs;
}

export interface ClaudeSessionOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly proc?: string;
}

const SESSION_ID = /^[a-z0-9][a-z0-9-]{7,63}$/i;
const MAX_DESCENDANTS = 64;
const METADATA_ATTEMPTS = 3;

export class ClaudeMetadataUnreadable extends Error {
  constructor() { super('Claude session metadata temporarily unreadable'); }
}

/** A procfs race belongs to one process, not to the whole generation. */
function processFault(error: unknown, bound: boolean): null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'ESRCH') {
    if (bound) throw new SourceStopped('session-ended');
    return null;
  }
  if (!bound) return null;
  throw error;
}

/** Field 22 of `/proc/<pid>/stat`: with the pid, it names one process for the whole boot. */
async function startTicks(proc: string, pid: number, bound: boolean): Promise<string | null> {
  const raw = await readFile(join(proc, String(pid), 'stat'), 'utf8').catch(error => processFault(error, bound));
  return raw?.slice(raw.lastIndexOf(')') + 2).split(' ')[19] ?? null;
}

/** Sample the native PTY owner without opening a CLI store. */
export async function readRoot(sid: string, identity: string, pid: number): Promise<Root | null> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const dir = join('/proc', String(pid));
    const before = await stat(dir);
    if (before.uid !== process.getuid?.()) return null;
    const start = await startTicks('/proc', pid, false);
    const after = await stat(dir);
    return before.ino === after.ino && before.uid === after.uid && start && /^\d+$/.test(start)
      ? { sid, identity, pid, start, uid: before.uid } : null;
  } catch {
    return null;
  }
}

async function children(proc: string, pid: number): Promise<number[]> {
  const raw = await readFile(join(proc, String(pid), 'task', String(pid), 'children'), 'utf8');
  return raw.split(' ').map(Number).filter(child => Number.isSafeInteger(child) && child > 1);
}

/** `CLAUDE_CONFIG_DIR` of the process itself: a launcher can give each session its own. */
async function configDir(proc: string, pid: number, env: ClaudeSessionOptions['env']) {
  const raw = await readFile(join(proc, String(pid), 'environ'), 'utf8');
  const own = raw.split('\0').find(item => item.startsWith('CLAUDE_CONFIG_DIR='))?.slice(18);
  const dir = own || env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, '.claude') : '');
  const values = raw.split('\0');
  const client = values.find(item => item.startsWith('H2A_NATIVE_PTY_SESSION='))?.slice('H2A_NATIVE_PTY_SESSION='.length);
  const base = values.find(item => item.startsWith('ANTHROPIC_BASE_URL='))?.slice('ANTHROPIC_BASE_URL='.length).trim();
  const route = client ? { client, base: base ? localOrigin(base) ?? 'invalid' : '' } : undefined;
  const homes = values.filter(item => item.startsWith('HOME='));
  const configs = values.filter(item => item.startsWith('CLAUDE_CONFIG_DIR='));
  const proven = own ? configs.length === 1 : configs.length === 0 && homes.length === 1 &&
    isAbsolute(homes[0]!.slice(5)) && join(homes[0]!.slice(5), '.claude') === dir;
  const external = values.some(item =>
    /^(ANTHROPIC_(BASE_URL|API_KEY|AUTH_TOKEN)|CLAUDE_CODE_(OAUTH_TOKEN|USE_BEDROCK|USE_VERTEX|USE_FOUNDRY))=.+/.test(item));
  const binding = external ? { externalQuota: true } : proven ? { seatDir: dir } : {};
  return isAbsolute(dir) ? { dir, route, binding } : null;
}

/** Only the session's own directory is an authority. Never guess from siblings. */
export async function readClaudeMetadata(path: string): Promise<Record<string, unknown> | null> {
  for (let attempt = 0; attempt < METADATA_ATTEMPTS; attempt++) {
    const file = await identifyFile(path);
    if (!file) return null;
    try {
      const row = await withFile(file, async (handle, size, mtime) => {
        if (size > 64 * 1024) throw new SourceStopped('access-refused');
        if (size === 0) return null;
        const bytes = await readRange(handle, 0, size);
        if (bytes.length !== size) return null;
        const after = await handle.stat({ bigint: true });
        if (after.nlink !== 1n || Number(after.size) !== size ||
            Number(after.mtimeMs) + Number(after.mtimeNs % 1000000n) / 1e6 !== mtime) return null;
        const value: unknown = JSON.parse(bytes.toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SourceStopped('access-refused');
        return value as Record<string, unknown>;
      });
      if (row) return row;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // The final open can have raced an unlink. A now-missing row is decisive.
  if (!await identifyFile(path)) return null;
  throw new ClaudeMetadataUnreadable();
}

type Candidate = Omit<ClaudeSession, 'transcript'> & { path: string };

async function sessionOf(pid: number, options: ClaudeSessionOptions, bound: boolean): Promise<Candidate | null> {
  const proc = options.proc ?? '/proc';
  const processDir = join(proc, String(pid));
  const owner = await stat(processDir).catch(error => processFault(error, bound));
  if (!owner || owner.uid !== process.getuid?.()) {
    if (bound) throw new SourceStopped('access-refused');
    return null;
  }
  const config = await configDir(proc, pid, options.env).catch(error => processFault(error, bound));
  if (!config) return null;
  const ticks = await startTicks(proc, pid, bound);
  if (!ticks || !/^\d+$/.test(ticks)) return null;
  const record = await readClaudeMetadata(join(config.dir, 'sessions', `${pid}.json`)).catch(async error => {
    if (error instanceof ClaudeMetadataUnreadable) {
      const current = await startTicks(proc, pid, bound);
      if (current === ticks) throw error;
      if (bound) throw new SourceStopped('identity-changed');
    }
    if (!bound) return null;
    throw error;
  });
  if (!record) {
    if (bound) throw new SourceStopped('access-refused');
    return null;
  }
  if (record.pid !== pid || record.procStart !== ticks) {
    if (bound) throw new SourceStopped('identity-changed');
    return null;
  }
  // A matching neighbour can still be a side chain or exit during the scan.
  const { sessionId, cwd, name } = record;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof cwd !== 'string' || !isAbsolute(cwd) ||
      record.agentId || record.isSidechain ||
      await readlink(join(processDir, 'cwd')).catch(error => processFault(error, bound)) !== cwd ||
      await startTicks(proc, pid, bound) !== ticks) {
    if (bound) throw new SourceStopped('identity-changed');
    return null;
  }
  const folder = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const path = join(config.dir, 'projects', folder, `${sessionId}.jsonl`);
  return { pid, sessionId, ...config.binding, ...(config.route ? { route: config.route } : {}), cwd, procStart: ticks, path, status: typeof record.status === 'string' ? record.status : '',
    ...(typeof record.statusUpdatedAt === 'number' ? { statusUpdatedAt: record.statusUpdatedAt } : {}),
    ...(typeof record.waitingFor === 'string' ? { waitingFor: record.waitingFor } : {}),
    ...(record.nameSource === 'user' || record.nameSource === 'auto' ? { nameSource: record.nameSource } : {}),
    ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}) };
}

/**
 * The session of the process that the terminal host started. A launcher may sit
 * between them: the nearest generation that holds a session decides, and two
 * sessions in the same generation are a doubt.
 */
export async function findClaudeSession(
  pid: number, options: ClaudeSessionOptions, prior?: ClaudeSession | null,
): Promise<ClaudeSession | null> {
  const proc = options.proc ?? '/proc';
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const rootStart = await startTicks(proc, pid, !!prior);
    if (!rootStart) return null;
    if (prior) {
      const ticks = prior.pid === pid ? rootStart : await startTicks(proc, prior.pid, true);
      if (ticks !== prior.procStart) throw new SourceStopped('identity-changed');
    }
    let generation = [pid];
    for (let seen = 0; generation.length > 0;) {
      seen += generation.length;
      if (seen > MAX_DESCENDANTS) return null;
      const rows = await Promise.all(generation.map(item => sessionOf(item, options, item === prior?.pid).catch(error => {
        if (error instanceof ClaudeMetadataUnreadable) return error;
        throw error;
      })));
      const sessions = rows.filter((item): item is Candidate => item !== null && !(item instanceof ClaudeMetadataUnreadable));
      if (sessions.length > 1) {
        const bound = sessions.find(item => item.pid === prior?.pid);
        if (bound) await identifyFile(bound.path); // a definite refusal still wins
        return null;
      }
      const unreadable = rows.find(item => item instanceof ClaudeMetadataUnreadable);
      if (unreadable) {
        if (prior?.transcript) await identifyFile(prior.transcript.path);
        const current = await startTicks(proc, pid, !!prior);
        if (!current) return null;
        if (current !== rootStart) throw new SourceStopped('identity-changed');
        throw unreadable;
      }
      const candidate = sessions[0];
      if (candidate) {
        // Decide ambiguity before opening any candidate's transcript.
        const { path, ...session } = candidate;
        let transcript;
        try { transcript = await identifyFile(path); }
        catch (error) {
          if (prior && prior.pid !== session.pid) return null;
          throw error;
        }
        if (session.pid !== pid && await startTicks(proc, session.pid, prior?.pid === session.pid) !== session.procStart) {
          if (prior?.pid === session.pid) throw new SourceStopped('identity-changed');
          return null;
        }
        const current = await startTicks(proc, pid, session.pid === pid || !!prior);
        if (!current) return null;
        if (current !== rootStart || (session.pid === pid && current !== session.procStart)) {
          throw new SourceStopped('identity-changed');
        }
        return { ...session, transcript };
      }
      generation = (await Promise.all(generation.map(item => children(proc, item)
        .catch(error => processFault(error, item === prior?.pid || (item === pid && !!prior)) ?? [])))).flat();
    }
  } catch (error) {
    if (error instanceof ClaudeMetadataUnreadable) throw error;
    const stop = sourceStop(error);
    if (stop) throw stop;
  }
  return null;
}
