// Loaded with `--import` in every thread: writes the address of each module that is loaded.
// A thread has its own environment, so the file is named after the process.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { threadName } from 'node:worker_threads';

registerHooks({
  load(url, context, nextLoad) {
    appendFileSync(`/tmp/joint-modules-${process.pid}`, `${threadName || 'main'} ${url}\n`);
    return nextLoad(url, context);
  },
});
