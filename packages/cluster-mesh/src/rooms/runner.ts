import { fork, type ForkOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Clock } from './clock.js';
import type { RulesAnswer, RulesCall } from './rules-process.js';

// The side of the service of one rules process: one app. Started, watched, stopped when it is at fault, started again.

export interface RulesEvents {
  ready(): void;
  /** The call of a room begins (0: nothing at work); `greedy` answers for the memory if it runs out from now on (0: nobody). */
  begins(running: number, greedy: number): void;
  /** In the order of the calls. */
  answers(answers: readonly RulesAnswer[]): void;
  /** Once, after everything that it has said. */
  ended(): void;
}
export interface RulesProcess {
  readonly pid?: number | undefined;
  send(calls: readonly RulesCall[]): void;
  /** Without waiting for the script. */
  stop(): void;
  residentMb(): number | undefined;
}
export type StartRules = (events: RulesEvents) => RulesProcess;

const heapMb = 64; // half of it is the limit of one call, in rules-process.ts
export const runnerLimits = { startMs: 5_000, lookMs: 100, silentLooks: 10, residentMb: 160, minuteMs: 60_000, restartsPerMinute: 3, pauseMs: 1_000, batch: 64 } as const;

/** Without the environment, files, network, programs, threads and native code. Older versions of Node cannot refuse the network. */
export const canConfine = (): boolean => process.allowedNodeEnvironmentFlags.has('--allow-net');

/** Files, network, programs, threads, native code and environment: a test tries each one (tests/fixtures/rooms/walls.mjs). */
export const confinement = {
  env: {}, serialization: 'advanced', stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
  execArgv: ['--permission', `--max-old-space-size=${heapMb}`, '--disallow-code-generation-from-strings'],
} satisfies ForkOptions;

export const forkRules: StartRules = (events) => {
  if (!canConfine()) throw new Error('Rooms: this version of Node cannot refuse the network to the rules of an app; it takes 25 or later');
  const program = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './rules-process.ts' : './rules-process.js', import.meta.url));
  const child = fork(program, ['rooms-rules'], confinement);
  let rest = Buffer.alloc(0);
  child.stdout?.on('data', (data: Buffer) => {
    const bytes = Buffer.concat([rest, data]);
    const whole = bytes.length - (bytes.length % 8);
    if (whole > 0) events.begins(bytes.readUInt32LE(whole - 8), bytes.readUInt32LE(whole - 4)); // only the last one matters
    rest = bytes.subarray(whole);
  });
  child.on('message', (message) => { if (message === 'ready') events.ready(); else events.answers(message as unknown as RulesAnswer[]); });
  let told = false;
  const ended = (): void => { if (!told) { told = true; events.ended(); } };
  child.on('error', () => { if (child.pid === undefined) ended(); });
  child.on('close', ended); // after the last bytes of the pipe
  return {
    pid: child.pid,
    send(calls) { if (child.connected) child.send([...calls], () => undefined); },
    stop() { child.kill('SIGKILL'); },
    residentMb() {
      try { return Number(readFileSync(`/proc/${child.pid}/statm`, 'utf8').split(' ')[1]) / 256; } catch { return undefined; } // it has just ended
    },
  };
};

export interface RunnerOptions {
  readonly source: string;
  readonly clock: Clock;
  readonly startRules: StartRules;
  readonly log: (message: string) => void;
  readonly onAnswer: (call: RulesCall, answer: RulesAnswer) => void;
  /** Every room is lost and may be opened again. `culprit`: the one at fault, or 0. `hopeless`: the script itself does not load,
   *  and this runner has stopped for good. */
  readonly onLost: (culprit: number, hopeless: boolean) => void;
}
export interface Runner {
  call(call: RulesCall): void;
  /** In the last minute. */
  restarts(): number;
  stop(): void;
}

export function createRunner({ source, clock, startRules, log, onAnswer, onLost }: RunnerOptions): Runner {
  const limits = runnerLimits;
  let current: { readonly rules: RulesProcess; why?: string } | undefined;
  let waiting: RulesCall[] = []; let sent: RulesCall[] = [];
  let ready = false; let loaded = false; let stopped = false; // `loaded`: the script has answered without an error
  let running = 0; let greedy = 0; let silent = 0;
  let restarts: number[] = [];
  let cancelStart = (): void => undefined; let cancelLook = (): void => undefined;

  function cut(why: string): void { if (current && current.why === undefined) { current.why = why; current.rules.stop(); } }
  function send(calls: RulesCall[]): void { sent = calls; silent = 0; current?.rules.send(calls); }
  function flush(): void { if (loaded && sent.length === 0 && waiting.length > 0) send(waiting.splice(0, limits.batch)); }

  // It counts its own looks instead of reading a clock: a pause of this side is one look, not a silence of the other. And one
  // call counts, not the sum of those that wait: each one says when it begins.
  function look(): void {
    if (ready && sent.length > 0) silent += 1;
    if (silent > limits.silentLooks) cut('no answer');
    if ((current?.rules.residentMb() ?? 0) > limits.residentMb) cut('memory');
    cancelLook = clock.after(limits.lookMs, look);
  }

  function start(): void {
    ready = false; loaded = false; running = 0; greedy = 0; silent = 0; sent = [];
    cancelStart = clock.after(limits.startMs, () => cut('start'));
    const mine: { rules: RulesProcess; why?: string } = { rules: startRules({
      ready() { if (current !== mine) return; cancelStart(); ready = true; send([{ op: 'load', source }]); },
      begins(room, guilty) { if (current === mine) { running = room; greedy = guilty; silent = 0; } },
      answers(answers) {
        if (current !== mine) return;
        const asked = sent; sent = [];
        if (!loaded) { // the answer to `load`, which is sent alone
          const error = answers[0]?.error;
          if (error !== undefined) { log(`the script does not load: ${error}`); cut('load'); return; }
          loaded = true;
        } else answers.forEach((answer, i) => { const call = asked[i]; if (call) onAnswer(call, answer); });
        flush();
      },
      ended() { if (current === mine) lost(mine.why); },
    }) };
    current = mine;
  }

  function lost(asked: string | undefined): void {
    current = undefined; cancelStart();
    if (stopped) return;
    // An end that we did not ask for is one of memory too: V8 stops at its limit, and the kernel at that of the pod.
    const fault = asked === 'no answer' ? running : greedy;
    waiting = []; sent = []; restarts.push(clock.mono());
    log(`rules process ended, ${asked ?? 'by itself'}, at fault: ${fault ? 'one room' : 'nobody'}`);
    const often = count() > limits.restartsPerMinute;
    // An error of the script is the same each time; an end without an answer may be chance, and is tried again.
    const hopeless = asked === 'load' || (often && !loaded);
    if (hopeless) stop(); else if (often) { ready = false; loaded = false; cancelStart = clock.after(limits.pauseMs, start); } else start();
    onLost(fault, hopeless);
  }
  function stop(): void { stopped = true; cancelStart(); cancelLook(); current?.rules.stop(); }
  function count(): number { const now = clock.mono(); restarts = restarts.filter((at) => now - at < limits.minuteMs); return restarts.length; }

  start();
  cancelLook = clock.after(limits.lookMs, look);
  return {
    call(call) { waiting.push(call); flush(); },
    restarts: count,
    stop,
  };
}
