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
  const [origin] = process.argv.slice(3);
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('ed25519');
  const { askFollow } = await import('../../../src/workstation/pages-follow/question.ts');
  process.exitCode = (await runFollow({
    signal: controller.signal,
    ask: async (stored, signal) => {
      process.stdout.write('ready\n');
      return askFollow({
        origin, artifactId: '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4', instance: 'claude:pages-fixture:0123456789ab',
        privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), stored, signal
      });
    },
    write: () => {}
  })).code;
}
