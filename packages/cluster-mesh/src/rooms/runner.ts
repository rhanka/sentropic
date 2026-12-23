import { fork, type ForkOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
