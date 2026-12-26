import { setTimeout as delay } from 'node:timers/promises';
import type { CheckTarget, FunctionSpec, FunctionState, FunctionStatus, HeapStatus, RestartCause } from './protocol.ts';
import { startProcess, startThread } from './runtime.ts';

export const defaultTimings = {
  /** Delay before each restart; the last one repeats. */
  restartDelaysMs: [1_000, 5_000, 30_000] as readonly number[],
  gamesRetryMs: 600_000,
  /** A function that served this long starts again from the first delay. */
  stableMs: 60_000,
  checkEveryMs: 5_000,
  /** Used until the function serves, so that a start is seen quickly. */
  recheckMs: 1_000,
  silenceMs: 30_000,
  startMs: 45_000,
  /**
   * The heap of each thread is read this often, and the thread is ended above `memoryCutMb`,
   * below its limit. Node alone does not contain a thread that reaches its limit: when a
   * collection ends more than 16 MB above it, V8 aborts the whole process.
   */
  heapEveryMs: 50,
};
export type Timings = typeof defaultTimings;

type Log = (message: string) => void;

/** Error messages may quote a setting, so only the type, the code and the code positions are logged. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'a thrown value that is not an error';
  const { code } = error as NodeJS.ErrnoException;
  const frames = (error.stack ?? '').split('\n').filter((line) => /^\s+at .+:\d+:\d+\)?$/u.test(line)).slice(0, 8);
  return [`${error.constructor.name}${typeof code === 'string' ? ` ${code}` : ''}`, ...frames].join('\n');
}

function supervise(spec: FunctionSpec, timings: Timings, log: Log) {
  let state: FunctionState = 'starting';
  let ready = false;
  let settled = false;
  let restarts = 0;
  let lastRestart: RestartCause | undefined;
  let pendingCause: RestartCause | undefined;
  let cutFor: RestartCause | undefined;
  let failures = 0;
  const kind = spec.kind ?? 'thread';
  const memoryKind = kind === 'process' ? 'RSS' : 'heap';
  const memory = { usedMb: 0, peakMb: 0, cutMb: spec.memoryCutMb };
  type Runtime = ReturnType<typeof startThread> | ReturnType<typeof startProcess>;
  let running: Runtime | undefined;
  let exited: Promise<number> = Promise.resolve(0);
  let restartTimer: NodeJS.Timeout | undefined;
  let nextRetryAt: string | undefined;
  let stopping = false;
  const final = () => state === 'refused' || state === 'superseded';

  function enter(next: FunctionState, isReady = false) {
    ready = isReady;
    if (next !== 'starting') settled = true;
    if (next === state) return;
    state = next;
    log(`joint: ${spec.name} ${next}`);
  }

  function cut(current: Runtime, cause: RestartCause, why: string) {
    const processMemoryCut = kind === 'process' && cause === 'memory';
    if (running !== current || cutFor || (!processMemoryCut && (stopping || final()))) return;
    log(`joint: ${spec.name} ${why}, its ${kind} is ended`);
    cutFor = cause;
    current.terminate();
  }

  function died() {
    running = undefined;
    const cause = cutFor ?? 'failure';
    cutFor = undefined;
    if (final()) { ready = false; return; }
    if (stopping) { enter('stopped'); return; }
    restarts += 1;
    pendingCause = cause;
    failures += 1;
    const throttled = spec.name === 'games' && failures >= 5;
    const wait = throttled ? timings.gamesRetryMs
      : timings.restartDelaysMs[Math.min(failures - 1, timings.restartDelaysMs.length - 1)]!;
    nextRetryAt = throttled ? new Date(Date.now() + wait).toISOString() : undefined;
    enter('restarting');
    log(`joint: ${spec.name} ${kind} ended, restart in ${wait} ms`);
    restartTimer = setTimeout(launch, wait);
  }

  async function watch(current: Runtime, target: CheckTarget) {
    let servingSince: number | undefined;
    let silentSince: number | undefined;
    let misses = 0;
    while (running === current && !stopping && !final()) {
      const asked = performance.now();
      // A check that throws must not end the process, and both functions with it.
      const result = await (async () => spec.check(target))().catch(() => undefined);
      if (running !== current || stopping || final() || cutFor) return;
      if (result) {
        silentSince = undefined;
        misses = 0;
        enter(result.state, result.ready);
        servingSince = result.state === 'serving' ? servingSince ?? asked : undefined;
        if (servingSince !== undefined && performance.now() - servingSince >= timings.stableMs) failures = 0;
      } else {
        servingSince = undefined;
        silentSince ??= asked;
        misses += 1;
        enter('unavailable');
        // Several misses are required, so that one stall of the whole process restarts nothing.
        if (misses >= 3 && performance.now() - silentSince >= timings.silenceMs) {
          cut(current, 'silence', 'stopped answering');
          return;
        }
      }
      const interval = state === 'serving' ? timings.checkEveryMs : timings.recheckMs;
      await delay(Math.max(0, interval - (performance.now() - asked)), undefined, { ref: false });
    }
  }

  async function watchMemory(current: Runtime) {
    let reported = false;
    const watching = () => running === current && !cutFor && (kind === 'process' || (!stopping && !final()));
    while (watching()) {
      try {
        const usedMb = await current.measure();
        if (!watching()) return;
        Object.assign(memory, { usedMb: Math.round(usedMb), peakMb: Math.max(memory.peakMb, Math.round(usedMb)) });
        if (usedMb > spec.memoryCutMb) cut(current, 'memory', `holds ${Math.round(usedMb)} MB of ${memoryKind}, more than ${spec.memoryCutMb} MB`);
      } catch (error) {
        if (!watching()) return;
        if (!reported) log(`joint: ${spec.name} ${memoryKind} could not be read, trying again: ${describeError(error)}`);
        reported = true;
      }
      await delay(timings.heapEveryMs, undefined, { ref: false });
    }
  }

  function launch() {
    restartTimer = undefined;
    nextRetryAt = undefined;
    let current: Runtime;
    try {
      current = spec.kind === 'process'
        ? startProcess(spec, (error) => log(`joint: ${spec.name} process group could not be ended: ${describeError(error)}`))
        : startThread(spec);
    } catch (error) {
      log(`joint: ${spec.name} ${kind} could not be created: ${describeError(error)}`);
      died();
      return;
    }
    lastRestart = pendingCause;
    running = current;
    const startLimit = setTimeout(() => { cut(current, 'start', 'did not start in time'); }, timings.startMs);
    current.onStart(() => { void watchMemory(current); });
    // A function that said its last word must still leave.
    let leaveTimer: NodeJS.Timeout | undefined;
    const leave = () => { leaveTimer = setTimeout(current.terminate, spec.stopGraceMs).unref(); };
    let listening = false;
    current.onMessage((message) => {
      if (stopping || final() || cutFor) return;
      clearTimeout(startLimit);
      if (message.type === 'listening' && !listening) {
        listening = true;
        void watch(current, message.target);
      }
      if (message.type === 'refused') {
        enter('refused');
        log(`joint: ${spec.name} refused its configuration${message.reason ? `: ${message.reason}` : ''}`);
        leave();
      }
      if (message.type === 'superseded') { enter('superseded'); leave(); }
    });
    current.onError((error) => {
      log(`joint: ${spec.name} ${kind} failed: ${describeError(error)}`);
      // Node ends a thread itself when it reaches its limit before the supervisor sees it.
      if ((error as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY') cutFor ??= 'memory';
    });
    exited = new Promise((resolve) => {
      current.onExit((code) => {
        clearTimeout(startLimit);
        clearTimeout(leaveTimer);
        died();
        resolve(code);
      });
    });
  }

  return {
    launch,
    killProcessGroup() { if (kind === 'process') running?.terminate(); },
    settled: () => settled,
    status: (): FunctionStatus => ({
      state, ready, restarts, ...(lastRestart ? { lastRestart } : {}),
      ...(nextRetryAt ? { nextRetryAt } : {}), ...(kind === 'process' ? { rss: { ...memory } } : {}),
    }),
    heap: (): HeapStatus => ({ ...memory }),
    /** Resolves to `false` when the function had to be cut or ended with an error. */
    async stop(): Promise<boolean> {
      stopping = true;
      ready = false;
      if (restartTimer) clearTimeout(restartTimer);
      nextRetryAt = undefined;
      const current = running;
      if (!current) { if (!final()) enter('stopped'); return true; }
      let cut = false;
      const limit = setTimeout(() => {
        cut = true;
        log(`joint: ${spec.name} did not stop in time, its ${kind} is ended`);
        current.terminate();
      }, spec.stopGraceMs);
      current.stop();
      const code = await exited;
      clearTimeout(limit);
      return !cut && code === 0;
    },
  };
}

export type Supervisor = ReturnType<typeof createSupervisor>;

export function createSupervisor(specs: readonly FunctionSpec[], { timings, log = console.error }: {
  timings?: Partial<Timings>; log?: Log;
} = {}) {
  const functions = specs.map((spec) => ({ spec, supervised: supervise(spec, { ...defaultTimings, ...timings }, log) }));
  const core = functions.filter(({ spec }) => spec.name !== 'games');
  let stopped: Promise<boolean> | undefined;
  return {
    start() { for (const { supervised } of functions) supervised.launch(); },
    killProcessGroups() { for (const { supervised } of functions) supervised.killProcessGroup(); },
    /** Every core function has started, refused, or failed once. */
    started: () => core.every(({ supervised }) => supervised.settled()),
    ready: () => stopped === undefined && core.some(({ supervised }) => supervised.status().ready),
    status: (): Record<string, FunctionStatus> =>
      Object.fromEntries(functions.map(({ spec, supervised }) => [spec.name, supervised.status()])),
    heap: (): Record<string, HeapStatus> => Object.fromEntries(
      functions.filter(({ spec }) => spec.kind !== 'process').map(({ spec, supervised }) => [spec.name, supervised.heap()])),
    /** Stops every function together. Resolves to `true` when all of them stopped by themselves. */
    stop() {
      stopped ??= Promise.all(functions.map(({ supervised }) => supervised.stop())).then((clean) => clean.every(Boolean));
      return stopped;
    },
  };
}
