import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { SeatWorkerReply } from './seats-worker.js';
import type { ReadSeats, SeatBatch } from './seats.js';

export function seatWorker(root: string, env: NodeJS.ProcessEnv): { read: ReadSeats; close: () => void } {
  let worker: Worker | undefined;
  const close = () => {
    const current = worker;
    worker = undefined;
    if (current) void current.terminate();
  };
  const read: ReadSeats = async (rows, signal, receive) => {
    signal.throwIfAborted();
    if (!worker) {
      const entry = new URL('./seats-worker.js', import.meta.url);
      if (!existsSync(entry)) throw new Error('Conductor seats require the built cluster-mesh package (dist)');
      const started = worker = new Worker(entry, { env, workerData: { root }, execArgv: [] });
      started.on('error', () => { if (worker === started) close(); });
      started.once('exit', () => { if (worker === started) worker = undefined; });
    }
    const current = worker;
    current.ref();
    return new Promise<SeatBatch>((resolve, reject) => {
      const finish = (error?: unknown) => {
        current.off('message', message).off('messageerror', finish).off('error', finish).off('exit', exited);
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
        current.unref();
        if (error) {
          if (worker === current) close();
          reject(error);
        } else {
          resolve(new Map());
        }
      };
      const message = (result: SeatWorkerReply) => {
        try {
          if (result === 'done') finish();
          else if (result === 'failed') finish(new Error('Conductor seat snapshot unavailable'));
          else receive(result);
        } catch (error) { finish(error); }
      };
      const exited = () => finish(new Error('Conductor seat worker exited before replying'));
      const abort = () => finish(signal.reason);
      const deadline = setTimeout(() => finish(new Error('Conductor seat worker timed out')), 30_000).unref();
      current.on('message', message).on('messageerror', finish).once('error', finish).once('exit', exited);
      signal.addEventListener('abort', abort, { once: true });
      try { current.postMessage(rows); } catch (error) { finish(error); }
    });
  };
  return { read, close };
}
