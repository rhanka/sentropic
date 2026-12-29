import { registerHooks } from 'node:module';

// Resolve the source tree's emitted .js specifiers to TypeScript where needed.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.endsWith('.js')) throw error;
      return next(specifier.slice(0, -3) + '.ts', context);
    }
  }
});

const [mode] = process.argv.slice(2);
const { runFollow } = await import('../../../src/workstation/pages-follow/follow.ts');
const controller = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => controller.abort());
const LATEST = 1798459200000;
const ok = (waiting, latest, stored) => ({ kind: 'ok', state: 'on', waiting, latest, stored });

if (mode === 'once') {
  const answers = [ok(1, LATEST, 0), ok(1, LATEST, LATEST)];
  let index = 0;
  process.exitCode = (await runFollow({
    once: true, signal: controller.signal,
    ask: async () => answers[index++] ?? ok(1, LATEST, LATEST),
    write: () => {}
  })).code;
} else if (mode === 'limit') {
  let time = 1700000000000;
  process.exitCode = (await runFollow({
    now: () => time,
    wait: async (ms) => { time += ms; },
    signal: controller.signal,
    ask: async () => ok(0, 0, 0),
    write: () => {}
  })).code;
} else if (mode === 'wait') {
  let asked = false;
  process.exitCode = (await runFollow({
    signal: controller.signal,
    ask: async () => {
      if (!asked) { asked = true; process.stdout.write('ready\n'); }
      return ok(0, 0, 0);
    },
    write: () => {}
  })).code;
} else {
  process.exitCode = await runFollow({
    signal: controller.signal,
    ask: (_stored, signal) => new Promise((_resolve, reject) => {
      process.stdout.write('ready\n');
      signal.addEventListener('abort', () => reject(new Error('down')), { once: true });
    }),
    write: () => {}
  });
}
