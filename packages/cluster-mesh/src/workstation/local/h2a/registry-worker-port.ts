import { Worker } from 'node:worker_threads';
import type { H2aRuntimePort } from './inject-ports.js';

type RegistryReader = NonNullable<H2aRuntimePort["readTempAuditRegistryAsync"]>;

/** Adapt the host's trusted registry module without loading a second runtime on the main thread. */
export function registryWorker(module: URL): RegistryReader {
  if (module.protocol !== 'file:') throw new Error('Expected a local registry module');
  const moduleURL = module.href;
  return async (path, signal) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./registry-worker.mjs', import.meta.url), {
      workerData: { moduleURL, path }, execArgv: [],
    });
    let abort: () => void;
    try {
      return await new Promise<Awaited<ReturnType<RegistryReader>>>(
        (resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          worker.once('message', resolve);
          worker.once('error', reject);
          worker.once('messageerror', reject);
          worker.once('exit', () => reject(new Error('Registry worker exited before replying')));
        },
      );
    } finally {
      signal.removeEventListener('abort', abort!);
      void worker.terminate();
    }
  };
}
