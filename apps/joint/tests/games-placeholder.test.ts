import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freePort } from './fixtures/host.ts';
import { startProgram } from './fixtures/program.ts';

for (const [production, override, expected] of [
  [false, false, 'refused'], [true, false, 'refused'], [true, true, 'serving'],
] as const) {
  test(`the Games placeholder is ${expected} with production=${production}, override=${override}`, async (t) => {
    const port = await freePort();
    const program = await startProgram(t, {
      JOINT_FUNCTIONS: 'games', JOINT_GAMES_PORT: String(port),
      ...(production ? { NODE_ENV: 'production' } : {}),
      ...(override ? { JOINT_GAMES_ALLOW_PLACEHOLDER: '1' } : {}),
    });
    await program.reach('games', expected);
    assert.deepEqual([(await program.health('/startupz')).status, (await program.health('/readyz')).status], [200, 503]);
    assert.equal((await program.functions()).games!.restarts, 0);
    if (expected === 'serving') {
      const call = (path: string, method = 'GET') =>
        fetch(`http://127.0.0.1:${port}${path}`, { method, signal: AbortSignal.timeout(500) });
      assert.deepEqual([(await call('/healthz')).status, (await call('/readyz')).status,
        (await call('/')).status, (await call('/healthz', 'POST')).status], [200, 200, 404, 405]);
    }
    assert.equal(await program.stop(), 0);
  });
}
