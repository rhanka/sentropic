import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { openGroup } from './group.js';
import { cleanOutput, maskText } from './text.js';

/** Kept in memory for the file of a long output. Beyond, only the end of the output is kept. */
const MAX_KEPT = 8 * 1024 * 1024, TAIL = 128 * 1024;
/** `docker run` gives a stop to its container only when it is asked politely first. */
const POLITE_MS = 1_200, SETTLE_MS = 1_800, DRAIN_MS = 150, LAST_MS = 100, LOOK_MS = 10;

const MARK = 'STP_COMMAND_ID';

export interface ProcessRequest {
  readonly file: string; readonly args: readonly string[]; readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number; readonly signal: AbortSignal;
  /** The kernel ends every process of the closed space with its first one, and that one last. Outside, a control group holds them. */
  readonly closed: boolean;
}

export interface ProcessEnd {
  readonly how: 'ended' | 'stopped' | 'timeout' | 'not-started';
  readonly code: number | null; readonly dropped: number;
  /** Masked, with hidden characters made visible. */
  readonly output: string;
  /** Standard output as the program wrote it, for a caller that reads names in it. Never given to the model. */
  raw(): Buffer;
  /** Processes of the command that are still there after the stop. */
  readonly left: number;
  /** False when a process that left its session and hid its origin could not be seen. */
  readonly followed: boolean;
  /** False when bwrap could not prepare the closed space: the command itself did not run. */
  readonly entered: boolean;
}

/** The system gives the number of a dead process to a new one. The start time tells them apart. */
export interface Started { readonly pid: number; readonly start: string }

/** Null when the process is gone. A dead one that nobody has read yet still has its number. */
export function statOf(pid: number): { readonly dead: boolean; readonly session: number; readonly start: string } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1'), parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { dead: /[ZX]/.test(parts[0]!), session: Number(parts[3]), start: parts[19]! };
  } catch { return null; }
}

/**
 * Living processes of one command, each one once: those of its group and of its session, those that carry its mark after they
 * left the session or lost their parent, and the first one of a closed space. No other process is ever signalled.
 */
export function livingOf(id: string, leader: Started, first: Started | null, group: readonly number[] = []): number[] {
  const needle = `${MARK}=${id}`, found = new Set(group), now = statOf(leader.pid);
  // The number of a session is free only once nobody is left in it. A leader with another start is the one of another program.
  const ours = leader.pid > 1 && (now === null || now.start === leader.start);
  for (const name of readdirSync('/proc')) {
    const pid = Number(name), stat = /^\d+$/.test(name) && pid !== process.pid ? statOf(pid) : null;
    if (!stat || stat.dead) continue;
    if ((ours && stat.session === leader.pid) || (first?.pid === pid && first.start === stat.start)) found.add(pid);
    else try { if (readFileSync(`/proc/${name}/environ`, 'latin1').split('\0').includes(needle)) found.add(pid); } catch { /* gone, or the process of another user */ }
  }
  return [...found];
}

const pause = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });
const signalTo = (pid: number, signal: NodeJS.Signals): void => { try { process.kill(pid, signal); } catch { /* gone */ } };

class Output {
  #parts: Buffer[] = []; #size = 0; #tail: Buffer = Buffer.alloc(0);
  dropped = 0;
  push(part: Buffer): void {
    const room = Math.max(0, MAX_KEPT - this.#size), kept = part.subarray(0, room), rest = part.subarray(room);
    if (kept.length > 0) { this.#parts.push(kept); this.#size += kept.length; }
    if (rest.length === 0) return;
    const tail = Buffer.concat([this.#tail, rest]);
    this.#tail = tail.subarray(Math.max(0, tail.length - TAIL));
    this.dropped += tail.length - this.#tail.length;
  }
  text(): string {
    // The first line after a gap can start inside a secret: it is dropped.
    const tail = this.#tail.toString('utf8'), start = this.dropped > 0 ? tail.indexOf('\n') + 1 : 0;
    const gap = this.dropped > 0 ? `\n[... ${this.dropped} bytes not kept ...]\n` : '';
    return maskText(cleanOutput(Buffer.concat(this.#parts).toString('utf8') + gap + tail.slice(start)));
  }
}

/** Runs one program with an empty input and no terminal. It never throws and leaves no process. */
export function runProcess(request: ProcessRequest): Promise<ProcessEnd> {
  const id = randomBytes(16).toString('hex'), output = new Output(), group = request.closed ? null : openGroup(id), followed = request.closed || group !== null;
  const [file, ...args] = group?.enter(request.file, request.args) ?? [request.file, ...request.args];
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file!, args, {
        cwd: request.cwd, env: { ...request.env, ...(request.closed ? {} : { [MARK]: id }) }, detached: true,
        stdio: ['ignore', 'pipe', 'pipe', request.closed ? 'pipe' : 'ignore'],
      });
    } catch { group?.remove(); resolve({ how: 'not-started', code: null, output: '', raw: () => Buffer.alloc(0), dropped: 0, left: 0, followed, entered: false }); return; }
    let how: ProcessEnd['how'] = 'ended', code: number | null = null, status = '', gone = false, settled = false, stopping = false;
    const names: Buffer[] = [], timers: NodeJS.Timeout[] = [], session = child.pid ?? 0, leader: Started = { pid: session, start: statOf(session)?.start ?? '' };
    const after = (ms: number, act: () => void): void => { timers.push(setTimeout(act, ms)); };
    let first: Started | null = null, limit = 0;
    /** What must be dead before the answer. bwrap tells the first process of the closed space. */
    const living = (): number[] => (request.closed ? livingOf(id, leader, first) : others());
    const others = (): number[] => (request.closed || session <= 1 ? [] : livingOf(id, leader, null, group?.members()));
    const kill = (signal: NodeJS.Signals): void => {
      if (session > 1 && !gone) signalTo(-session, signal);
      for (const pid of others()) signalTo(pid, signal);
    };
    const settle = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      limit = Math.max(limit || Date.now() + SETTLE_MS, Date.now() + LAST_MS);
      for (const timer of timers) clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
      let left = living();
      // The kernel needs a moment to end them.
      while (left.length > 0 && Date.now() < limit) { group?.kill(); for (const pid of left) signalTo(pid, 'SIGKILL'); await pause(LOOK_MS); left = living(); }
      group?.remove();
      for (const stream of child.stdio) stream?.destroy();
      resolve({ how, code, output: output.text(), raw: () => Buffer.concat(names), dropped: output.dropped, left: left.length, followed,
        entered: how !== 'not-started' && (how !== 'ended' || !request.closed || status.includes('"exit-code"')) });
    };
    const stop = (cause: 'stopped' | 'timeout'): void => {
      if (stopping || settled) return;
      stopping = true;
      limit = Date.now() + SETTLE_MS;
      how = cause;
      kill(request.closed ? 'SIGKILL' : 'SIGTERM');
      if (!request.closed) after(POLITE_MS, () => { kill('SIGKILL'); after(DRAIN_MS, settle); });
      after(SETTLE_MS, settle);
    };
    const onAbort = (): void => stop('stopped');
    child.stdout?.on('data', (part: Buffer) => { output.push(part); if (output.dropped === 0) names.push(part); });
    child.stderr?.on('data', (part: Buffer) => output.push(part));
    child.stdio[3]?.on('data', (part: Buffer) => { 
      if (status.length < 4096) status += part.toString('utf8');
      const pid = first ? 0 : Number(/"child-pid"\s*:\s*(\d+)/.exec(status)?.[1] ?? 0), stat = pid > 1 ? statOf(pid) : null;
      if (stat && !stat.dead) first = { pid, start: stat.start };
    });
    for (const stream of child.stdio) stream?.on('error', () => { /* closed by the end of the program */ });
    child.once('error', () => { if (child.pid === undefined) { how = 'not-started'; settle(); } });
    child.once('exit', (exitCode) => {
      gone = true;
      code = exitCode;
      // What a process left behind had already written is still read, then `settle` ends it.
      if (!stopping || others().length === 0) after(DRAIN_MS, settle);
    });
    child.once('close', () => { if (!stopping || others().length === 0) settle(); });
    after(request.timeoutMs, () => stop('timeout'));
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener('abort', onAbort, { once: true });
  });
}
