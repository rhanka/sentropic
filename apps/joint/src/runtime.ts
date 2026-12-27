import { fork } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import type { FromThread, ProcessFunction, ThreadFunction, ToThread } from './protocol.ts';

function isFunctionMessage(value: unknown): value is FromThread {
  if (value === null || typeof value !== 'object' || !('type' in value)) return false;
  if (value.type === 'superseded') return true;
  if (value.type === 'refused') return !('reason' in value) || typeof value.reason === 'string';
  if (value.type !== 'listening' || !('target' in value)) return false;
  const target = value.target;
  return target !== null && typeof target === 'object' && 'port' in target
    && typeof target.port === 'number' && Number.isInteger(target.port) && target.port > 0 && target.port <= 65_535
    && (!('host' in target) || typeof target.host === 'string');
}

export function startThread(spec: ThreadFunction) {
  const worker = new Worker(spec.entry, {
    name: spec.name, workerData: spec.data, env: { ...spec.env },
    resourceLimits: { maxOldGenerationSizeMb: spec.memoryMb },
  });
  return {
    measure: async () => (await worker.getHeapStatistics()).used_heap_size / 1_048_576,
    onStart: (listener: () => void) => worker.once('online', listener),
    onMessage: (listener: (message: FromThread) => void) => worker.on('message', listener),
    onError: (listener: (error: Error) => void) => worker.on('error', listener),
    onExit: (listener: (code: number) => void) => worker.once('exit', listener),
    terminate: () => { void worker.terminate(); },
    stop: () => worker.postMessage({ type: 'stop' } satisfies ToThread),
  };
}

export function startProcess(spec: ProcessFunction, onSignalError: (error: unknown) => void) {
  const child = fork(spec.entry, [], {
    detached: true,
    env: { ...spec.env },
    execArgv: [`--max-old-space-size=${spec.memoryMb}`],
    stdio: ['ignore', 'ignore', spec.name === 'games' ? 'inherit' : 'ignore', 'ipc'],
  });
  const pid = child.pid;
  let groupEnded = false;
  function killGroup() {
    if (pid === undefined || groupEnded) return;
    try {
      // detached creates a new group whose ID is the PID of the child we started.
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        onSignalError(error);
        return;
      }
    }
    groupEnded = true;
  }
  return {
    async measure() {
      let totalKiB = 0;
      for (const entry of await readdir('/proc')) {
        if (!/^\d+$/u.test(entry)) continue;
        try {
          const stat = await readFile(`/proc/${entry}/stat`, 'utf8');
          // The name in parentheses can itself contain spaces and closing parentheses.
          const [, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (Number(group) !== pid) continue;
          const status = await readFile(`/proc/${entry}/status`, 'utf8');
          // VmRSS is already in KiB. Processes without an address space have no VmRSS.
          totalKiB += Number(/^VmRSS:\s+(\d+) kB$/mu.exec(status)?.[1] ?? 0);
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
        }
      }
      return totalKiB / 1024;
    },
    onStart: (listener: () => void) => child.once('spawn', listener),
    onMessage: (listener: (message: FromThread) => void) => child.on('message', (message) => {
      if (isFunctionMessage(message)) listener(message);
    }),
    onError: (listener: (error: Error) => void) => child.on('error', listener),
    onExit(listener: (code: number) => void) {
      // A leader that leaves on its own can still have children in its group.
      child.once('exit', killGroup);
      child.once('close', (code) => listener(code ?? 1));
    },
    terminate: killGroup,
    stop() {
      // A child may disconnect or exit between the check and the send.
      if (child.connected) child.send({ type: 'stop' } satisfies ToThread, () => {});
    },
  };
}
