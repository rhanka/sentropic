// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const tripwire = 'data:text/javascript,' + encodeURIComponent(
  "import { Server } from 'node:net'; Server.prototype.listen = () => process.exit(42);",
);
const start = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, ['--import', tripwire, entry], {
  env, encoding: 'utf8', timeout: 5_000,
});

test('joint refuses legacy Games inputs before any listener', () => {
  assert.equal(start({ JOINT_FUNCTIONS: 'pages,remote' }).status, 42);
  for (const [env, setting] of [
    [{ JOINT_FUNCTIONS: 'games' }, 'JOINT_FUNCTIONS'],
    [{ JOINT_FUNCTIONS: 'games,remote' }, 'JOINT_FUNCTIONS'],
    [{ JOINT_FUNCTIONS: 'pages, games, remote' }, 'JOINT_FUNCTIONS'],
    [{ JOINT_FUNCTIONS: 'pages,remote,games' }, 'JOINT_FUNCTIONS'],
    [{ JOINT_FUNCTIONS: 'pages,remote', JOINT_GAMES_PORT: '8082' }, 'JOINT_GAMES_PORT'],
    [{ JOINT_FUNCTIONS: 'pages,remote', JOINT_GAMES_FUTURE: '' }, 'JOINT_GAMES_FUTURE'],
    [{ JOINT_FUNCTIONS: 'pages,remote', GAMES_DATABASE_URL: 'synthetic-secret' }, 'GAMES_DATABASE_URL'],
    [{ JOINT_FUNCTIONS: 'pages,remote', GAMES_FUTURE: '' }, 'GAMES_FUTURE'],
  ] as const) {
    const child = start(env);
    assert.equal(child.status, 1, setting);
    assert.match(child.stderr, new RegExp(`Invalid joint configuration: ${setting}`, 'u'));
    assert.doesNotMatch(child.stderr, /synthetic-secret/u);
  }
});
