// Loaded with `--import` in every thread: writes the address of each module that is loaded.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { threadName } from 'node:worker_threads';

registerHooks({
  load(url, context, nextLoad) {
    appendFileSync(process.env.TRACE_MODULES ?? '/tmp/trace-modules', `${threadName || 'main'} ${url}\n`);
    return nextLoad(url, context);
  },
});
