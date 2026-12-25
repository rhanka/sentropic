import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { H2aRuntimePort } from './inject-ports.js';

type RegistryReader = NonNullable<H2aRuntimePort['readTempAuditRegistryAsync']>;

/** Adapt the host's trusted registry module without loading a second runtime on the main thread. */
export function registryWorker(module: URL): RegistryReader {
  if (module.protocol !== 'file:') throw new Error('Expected a local registry module');
  const moduleURL = module.href;
  let idle: { worker: Worker; expiry: NodeJS.Timeout } | undefined;
  return async (path, signal) => {
    signal.throwIfAborted();
    const warm = idle;
    idle = undefined;
    clearTimeout(warm?.expiry);
    const worker = warm?.worker ?? new Worker(new URL('./registry-worker.mjs', import.meta.url), {
      workerData: { moduleURL }, execArgv: [],
    });
    worker.ref();
    const discard = () => {
      if (idle?.worker === worker) {
        clearTimeout(idle.expiry);
        idle = undefined;
      }
      void worker.terminate();
    };
    const failed = new AbortController();
    worker.once('exit', () => {
      if (idle?.worker === worker) discard();
      failed.abort(new Error('Registry worker exited before replying'));
    });
    worker.once('messageerror', error => failed.abort(error));
    const stop = failed.signal;
    const abort = () => failed.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const reply = once(worker, 'message', { signal: stop });
      worker.postMessage(path);
      const [result] = await reply as [Awaited<ReturnType<RegistryReader>> | null];
      if (result === null) throw new Error('Registry decode failed');
      // Allow one more poll plus scheduling slack. Never keep the host alive.
      if (!warm && !idle) {
        idle = { worker, expiry: setTimeout(discard, 35000).unref() };
        worker.unref();
      }
      return result;
    } catch (error) {
      stop.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      worker.once('error', discard);
      if (idle?.worker !== worker) discard();
    }
  };
}
