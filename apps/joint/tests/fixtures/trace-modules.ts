// Loaded with `--import` in every thread: writes the address of each module that is loaded.
// A thread has its own environment, so the file is named after the process.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import * as threads from 'node:worker_threads';

// Node 26 has it; the pinned Node types do not know it yet.
const { threadName } = threads as unknown as { threadName: string };

registerHooks({
  load(url, context, nextLoad) {
    appendFileSync(`/tmp/joint-modules-${process.pid}`, `${threadName || 'main'} ${url}\n`);
    return nextLoad(url, context);
  },
});
