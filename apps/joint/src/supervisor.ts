import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { CheckTarget, FromThread, FunctionSpec, FunctionState, FunctionStatus, ToThread } from './protocol.ts';

export const defaultTimings = {
  /** Delay before each restart; the last one repeats. */
  restartDelaysMs: [1_000, 5_000, 30_000] as readonly number[],
  /** A function that served this long starts again from the first delay. */
  stableMs: 60_000,
  checkEveryMs: 5_000,
  /** Used until the function serves, so that a start is seen quickly. */
  recheckMs: 1_000,
  silenceMs: 30_000,
  startMs: 45_000,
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
  let failures = 0;
  let thread: Worker | undefined;
  let exited: Promise<number> = Promise.resolve(0);
  let restartTimer: NodeJS.Timeout | undefined;
  let stopping = false;
  const final = () => state === 'refused' || state === 'superseded';

  function enter(next: FunctionState, isReady = false) {
    ready = isReady;
    if (next !== 'starting') settled = true;
    if (next === state) return;
    state = next;
    log(`joint: ${spec.name} ${next}`);
  }

  function died() {
    thread = undefined;
    if (final()) { ready = false; return; }
    if (stopping) { enter('stopped'); return; }
    restarts += 1;
    const wait = timings.restartDelaysMs[Math.min(failures, timings.restartDelaysMs.length - 1)]!;
    failures += 1;
    enter('restarting');
    log(`joint: ${spec.name} thread ended, restart in ${wait} ms`);
    restartTimer = setTimeout(launch, wait);
  }

  async function watch(current: Worker, target: CheckTarget) {
    const listeningSince = performance.now();
    let silentSince: number | undefined;
    let misses = 0;
    while (thread === current && !stopping && !final()) {
      const asked = performance.now();
      const result = await spec.check(target);
      if (thread !== current || stopping || final()) return;
      if (result) {
        silentSince = undefined;
        misses = 0;
        enter(result.state, result.ready);
        if (performance.now() - listeningSince >= timings.stableMs) failures = 0;
      } else {
        silentSince ??= asked;
        misses += 1;
        enter('unavailable');
        // Several misses are required, so that one stall of the whole process restarts nothing.
        if (misses >= 3 && performance.now() - silentSince >= timings.silenceMs) {
          log(`joint: ${spec.name} stopped answering, its thread is ended`);
          void current.terminate();
          return;
        }
      }
      await delay(state === 'serving' ? timings.checkEveryMs : timings.recheckMs, undefined, { ref: false });
    }
  }

  function launch() {
    restartTimer = undefined;
    let current: Worker;
    try {
      current = new Worker(spec.entry, {
        name: spec.name, workerData: spec.data, env: { ...spec.env },
        resourceLimits: { maxOldGenerationSizeMb: spec.memoryMb },
      });
    } catch (error) {
      log(`joint: ${spec.name} thread could not be created: ${describeError(error)}`);
      died();
      return;
    }
    thread = current;
    const startLimit = setTimeout(() => {
      log(`joint: ${spec.name} did not start in time, its thread is ended`);
      void current.terminate();
    }, timings.startMs);
    // A function that said its last word must still leave.
    const leave = () => { setTimeout(() => { void current.terminate(); }, spec.stopGraceMs).unref(); };
    current.on('message', (message: FromThread) => {
      clearTimeout(startLimit);
      if (message.type === 'listening') void watch(current, message.target);
      if (message.type === 'refused') {
        enter('refused');
        log(`joint: ${spec.name} refused its configuration${message.reason ? `: ${message.reason}` : ''}`);
        leave();
      }
      if (message.type === 'superseded') { enter('superseded'); leave(); }
    });
    current.on('error', (error) => { log(`joint: ${spec.name} thread failed: ${describeError(error)}`); });
    exited = new Promise((resolve) => {
      current.once('exit', (code) => { clearTimeout(startLimit); died(); resolve(code); });
    });
  }

  return {
    launch,
    settled: () => settled,
    status: (): FunctionStatus => ({ state, ready, restarts }),
    /** Resolves to `false` when the thread had to be cut or ended with an error. */
    async stop(): Promise<boolean> {
      stopping = true;
      ready = false;
      if (restartTimer) clearTimeout(restartTimer);
      const current = thread;
      if (!current) { if (!final()) enter('stopped'); return true; }
      let cut = false;
      const limit = setTimeout(() => {
        cut = true;
        log(`joint: ${spec.name} did not stop in time, its thread is ended`);
        void current.terminate();
      }, spec.stopGraceMs);
      current.postMessage({ type: 'stop' } satisfies ToThread);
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
  let stopped: Promise<boolean> | undefined;
  return {
    start() { for (const { supervised } of functions) supervised.launch(); },
    /** Every function has started, refused, or failed once: a broken one must not have the pod killed. */
    started: () => functions.every(({ supervised }) => supervised.settled()),
    ready: () => stopped === undefined && functions.some(({ supervised }) => supervised.status().ready),
    status: (): Record<string, FunctionStatus> =>
      Object.fromEntries(functions.map(({ spec, supervised }) => [spec.name, supervised.status()])),
    /** Stops every thread together. Resolves to `true` when all of them stopped by themselves. */
    stop() {
      stopped ??= Promise.all(functions.map(({ supervised }) => supervised.stop())).then((clean) => clean.every(Boolean));
      return stopped;
    },
  };
}
