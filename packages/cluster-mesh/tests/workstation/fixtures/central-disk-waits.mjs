import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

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

const [mode, root, value] = process.argv.slice(2);
const ready = () => fs.writeSync(1, 'ready\n');
const cell = new Int32Array(new SharedArrayBuffer(4));
function waitForRelease() {
  while (!fs.existsSync(join(root, 'release'))) Atomics.wait(cell, 0, 0, 5);
}

if (mode === 'hold') {
  const { withLockSync } = await import('../../../src/workstation/local/h2a/runtime/local-files/locks.ts');
  const governance = join(root, 'governance');
  fs.mkdirSync(governance, { mode: 0o700 });
  withLockSync(join(governance, '.lock'), () => {
    ready();
    waitForRelease();
  });
} else {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).includes('.json.tmp-') && String(to).endsWith('/' + value + '.json')) {
      ready();
      waitForRelease();
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const { updatePresence } = await import('../../../src/workstation/local/h2a/runtime/local-files/presence.ts');
  if (!updatePresence(root, value, { heartbeatAt: new Date().toISOString() })) throw new Error('heartbeat refused');
}
