// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const entry = '/srv/games/main.mjs';
const env = {
  GAMES_PUBLIC_ORIGIN: 'https://games.example',
  GAMES_OIDC_ISSUER: 'https://issuer.example',
  GAMES_OIDC_CLIENT_ID: 'games-test',
  GAMES_OIDC_CLIENT_SECRET: 'synthetic-secret',
  GAMES_SESSION_KEY: Buffer.alloc(32, 1).toString('base64url'),
  GAMES_MESH_ID: 'games-test',
  GAMES_TENANT_ID: 'test',
  GAMES_DATABASE_URL: 'postgresql://games_runtime:synthetic-password@127.0.0.1:1/games',
  GAMES_CATALOG_PATH: '/fixture/catalog.json',
  GAMES_S3_ENDPOINT: 'https://marks.example',
  GAMES_S3_REGION: 'test',
  GAMES_S3_BUCKET: 'games-test',
  GAMES_S3_ACCESS_KEY_ID: 'synthetic-id',
  GAMES_S3_SECRET_ACCESS_KEY: 'synthetic-key',
};

test('the standalone bundle refuses joint settings and wrong database identities before binding', () => {
  const tripwire = 'data:text/javascript,' + encodeURIComponent(
    "import { Server } from 'node:net'; Server.prototype.listen = () => process.exit(42);",
  );
  const start = (overrides) => spawnSync(process.execPath, ['--import', tripwire, entry], {
    env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(start({}).status, 42);
  for (const overrides of [
    { JOINT_FUNCTIONS: 'games' },
    { JOINT_GAMES_PORT: '' },
    { JOINT_FUTURE: 'synthetic-secret' },
    { GAMES_DATABASE_URL: env.GAMES_DATABASE_URL.replace('/games', '/remote') },
    { GAMES_DATABASE_URL: env.GAMES_DATABASE_URL.replace('games_runtime', 'games_migration') },
    { GAMES_DATABASE_URL: env.GAMES_DATABASE_URL + '?database=remote' },
    { GAMES_DATABASE_URL: env.GAMES_DATABASE_URL + '?user=games_migration' },
  ]) {
    const result = start(overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Games settings refused/u);
    assert.doesNotMatch(result.stderr, /synthetic-/u);
  }
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`serves liveness, stays unready without its dependencies and drains on ${signal}`, { timeout: 12_000 }, async (t) => {
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const { port } = reserve.address();
    await new Promise((resolve) => reserve.close(resolve));

    const child = spawn(process.execPath, ['--max-old-space-size=128', entry], {
      env: { ...env, GAMES_PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit'],
    });
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    });
    const probe = (path) => fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(4_000) });
    let live;
    for (let attempt = 0; attempt < 100 && !live; attempt += 1) {
      live = await probe('/healthz').catch(() => undefined);
      if (!live) await delay(50);
    }
    assert.equal(live?.status, 200);
    assert.equal((await probe('/readyz')).status, 503);
    assert.equal(child.kill(signal), true);
    assert.deepEqual(await exit, [0, null]);
  });
}
