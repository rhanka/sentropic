// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { cleanOutput, maskText } from './text.js';

/** Kept in memory for the file of a long output. Beyond, only the end of the output is kept. */
const MAX_KEPT = 8 * 1024 * 1024, TAIL = 128 * 1024;
const SETTLE_MS = 1_800, DRAIN_MS = 150, LAST_MS = 100, LOOK_MS = 10;

export interface ProcessRequest {
  readonly file: string; readonly args: readonly string[]; readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number; readonly signal: AbortSignal;
  /** A host process has no trusted sandbox status stream. */
  readonly host?: boolean;
}

export interface ProcessEnd {
  readonly how: 'ended' | 'stopped' | 'timeout' | 'not-started';
  readonly code: number | null; readonly dropped: number;
  /** Masked, with hidden characters made visible. */
  readonly output: string;
  /** Standard output as the program wrote it, for a caller that reads names in it. Never given to the model. */
  raw(): Buffer;
  /** Processes of the command that are still there after the stop. */
  readonly left: number | 'unknown';
  /** False when bwrap could not prepare the closed space: the command itself did not run. */
  readonly entered: boolean;
}

/** The system gives the number of a dead process to a new one. The start time tells them apart. */
interface Started { readonly pid: number; readonly start: string }

/** Null when the process is gone. A dead one that nobody has read yet still has its number. */
function statOf(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1'), parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { dead: /[ZXx]/.test(parts[0]!), parent: Number(parts[1]), session: Number(parts[3]), start: parts[19]! };
  } catch { return null; }
}

/** Keep tracking a descendant even after it changes session or is reparented. */
function trackHost(leader: Started) {
  let known = new Map<number, string>([[leader.pid, leader.start]]);
  return (): Started[] => {
    let entries: string[];
    try { entries = readdirSync('/proc'); } catch { return []; }
    const snapshot = new Map<number, NonNullable<ReturnType<typeof statOf>>>();
    const children = new Map<number, number[]>();
    for (const name of entries) {
      const pid = Number(name);
      if (!/^\d+$/.test(name) || pid <= 1 || pid === process.pid) continue;
      const stat = statOf(pid);
      if (!stat) continue;
      snapshot.set(pid, stat);
      const siblings = children.get(stat.parent);
      if (siblings) siblings.push(pid);
      else children.set(stat.parent, [pid]);
    }
    const current = new Map<number, string>();
    const sessionLeader = snapshot.get(leader.pid);
    const sameSession = leader.pid > 1 && (!sessionLeader || sessionLeader.start === leader.start);
    for (const [pid, stat] of snapshot) {
      if (known.get(pid) === stat.start || (sameSession && stat.session === leader.pid)) current.set(pid, stat.start);
    }
    for (const pid of current.keys()) {
      for (const child of children.get(pid) ?? []) current.set(child, snapshot.get(child)!.start);
    }
    known = current;
    return [...current].flatMap(([pid, start]) => snapshot.get(pid)!.dead ? [] : [{ pid, start }]);
  };
}

function livingOf(leader: Started, first: Started | null): number[] {
  const found: number[] = [], now = statOf(leader.pid);
  const ours = leader.pid > 1 && (now === null || now.start === leader.start);
  for (const name of readdirSync('/proc')) {
    const pid = Number(name), stat = /^\d+$/.test(name) && pid !== process.pid ? statOf(pid) : null;
    if (!stat || stat.dead) continue;
    if ((ours && stat.session === leader.pid) || (first?.pid === pid && first.start === stat.start)) found.push(pid);
  }
  return found;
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

/** Runs one program with an empty input and no terminal, then stops any observed descendants. */
export function runProcess(request: ProcessRequest): Promise<ProcessEnd> {
  const output = new Output();
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(request.file, request.args, {
        cwd: request.cwd, env: request.env, detached: true,
        stdio: request.host ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'],
      });
    } catch { resolve({ how: 'not-started', code: null, output: '', raw: () => Buffer.alloc(0), dropped: 0, left: 0, entered: false }); return; }
    let how: ProcessEnd['how'] = 'ended', code: number | null = null, status = '', gone = false, settled = false, stopping = false;
    const names: Buffer[] = [], timers: NodeJS.Timeout[] = [], session = child.pid ?? 0, leader: Started = { pid: session, start: statOf(session)?.start ?? '' };
    const hostTree = request.host ? trackHost(leader) : undefined;
    const tracking = hostTree && setInterval(hostTree, LOOK_MS).unref();
    const after = (ms: number, act: () => void): void => { timers.push(setTimeout(act, ms)); };
    let first: Started | null = null, limit = 0;
    /** What must be dead before the answer. bwrap tells the first process of the closed space. */
    const living = () => livingOf(leader, first);
    const kill = (signal: NodeJS.Signals): void => {
      if (session > 1 && !gone) signalTo(-session, signal);
    };
    const settle = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      limit = Math.max(limit || Date.now() + SETTLE_MS, Date.now() + LAST_MS);
      for (const timer of timers) clearTimeout(timer);
      clearInterval(tracking);
      request.signal.removeEventListener('abort', onAbort);
      let left = reap();
      // The kernel needs a moment to end them.
      while (left > 0 && Date.now() < limit) { await pause(LOOK_MS); left = reap(); }
      for (const stream of child.stdio) stream?.destroy();
      // A host process can fork and detach between snapshots.
      resolve({ how, code, output: output.text(), raw: () => Buffer.concat(names), dropped: output.dropped,
        left: hostTree && how !== 'not-started' ? 'unknown' : left,
        entered: how !== 'not-started' && (request.host || how !== 'ended' || status.includes('"exit-code"')) });
    };
    const reap = (): number => {
      if (hostTree) {
        const found = hostTree();
        for (const { pid, start } of found) if (statOf(pid)?.start === start) signalTo(pid, 'SIGKILL');
        return found.length;
      }
      const found = living();
      for (const pid of found) signalTo(pid, 'SIGKILL');
      return found.length;
    };
    const stop = (cause: 'stopped' | 'timeout'): void => {
      if (stopping || settled) return;
      stopping = true;
      limit = Date.now() + SETTLE_MS;
      how = cause;
      if (hostTree) reap();
      kill('SIGKILL');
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
      after(DRAIN_MS, settle);
    });
    child.once('close', () => { void settle(); });
    after(request.timeoutMs, () => stop('timeout'));
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener('abort', onAbort, { once: true });
  });
}
