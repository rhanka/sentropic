/**
 * Find the transcript of one running Claude Code process.
 *
 * Claude Code keeps `sessions/<pid>.json` for each interactive process and
 * appends to `projects/<folder>/<session>.jsonl`. It does not keep that file
 * open, so the process table cannot name it. The link is therefore: the process
 * of the shared terminal, the record that process wrote about itself, then the
 * file of that exact session. Only a confirmed stop or refusal ends a watch
 * immediately. An inconclusive lookup returns null.
 */
import { readFile, stat, readlink } from 'node:fs/promises';
import { localOrigin } from './pane-gateway.js';
import { isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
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
const METADATA_RETRY_MS = 5;
const METADATA_BUDGET_MS = 20;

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
async function metadata(path: string, retry: () => Promise<boolean>): Promise<Record<string, unknown> | null> {
  let file = await identifyFile(path);
  if (!file) return null;
  for (let attempt = 1; ; attempt++) {
    let malformed: SyntaxError | undefined;
    try {
      const row = await withFile(file, async (handle, size) => {
        if (size === 0) return null;
        if (size > 64 * 1024) return { record: null };
        const before = await handle.stat({ bigint: true });
        if (before.size !== BigInt(size) || before.nlink !== 1n) return null;
        const bytes = await readRange(handle, 0, size);
        const after = await handle.stat({ bigint: true });
        if (bytes.length !== size || after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs || after.nlink !== before.nlink) return null;
        const value = JSON.parse(bytes.toString('utf8'));
        return { record: value && typeof value === 'object' ? value : null };
      });
      if (row) return row.record;
    } catch (error) {
      if (error instanceof SyntaxError) malformed = error;
      else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // A vanished row is decisive. A replacement gets a fresh identity.
    file = await identifyFile(path);
    if (!file) return null;
    if (attempt === METADATA_ATTEMPTS || !await retry()) {
      if (malformed) throw malformed;
      return null;
    }
  }
}

type Candidate = Omit<ClaudeSession, 'transcript'> & { path: string };

async function sessionOf(pid: number, options: ClaudeSessionOptions, bound: boolean,
  retry: () => Promise<boolean>): Promise<Candidate | null> {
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
  const record = await metadata(join(config.dir, 'sessions', `${pid}.json`), retry).catch(error => {
    if (!bound) return null;
    throw error;
  });
  if (!record) return null;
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
  // Share the wait budget across generations so a launcher tree cannot
  // accumulate a fresh delay for every process.
  let retryUntil: number | undefined;
  const retry = async () => {
    const now = performance.now();
    retryUntil ??= now + METADATA_BUDGET_MS;
    if (now + METADATA_RETRY_MS > retryUntil) return false;
    await wait(METADATA_RETRY_MS);
    return true;
  };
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
      const sessions = (await Promise.all(generation.map(item => sessionOf(item, options, item === prior?.pid, retry))))
        .filter((item): item is Candidate => item !== null);
      if (sessions.length > 1) {
        const bound = sessions.find(item => item.pid === prior?.pid);
        if (bound) await identifyFile(bound.path); // a definite refusal still wins
        return null;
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
    const stop = sourceStop(error);
    if (stop) throw stop;
  }
  return null;
}
