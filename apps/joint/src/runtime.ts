import { Worker } from 'node:worker_threads';
import type { FromThread, FunctionSpec, ToThread } from './protocol.ts';

export function startThread(spec: FunctionSpec) {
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
