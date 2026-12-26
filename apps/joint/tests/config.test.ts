import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type FunctionConfig, pagesVariables, takeJointConfig } from '../src/config.ts';

const remote = { REMOTE_TENANT_ID: 'tenant-value', REMOTE_SESSION_KEY_REF: 'remote-session' };
const pages = { PUBLIC_URL: 'https://pages.sent-tech.ca', DATABASE_URL: 'postgres://pages-secret', PAGES_ARTIFACTS: 'on' };

test('JOINT_FUNCTIONS is required and accepts only known functions, once each', () => {
  for (const value of [undefined, '', ' ', 'page', 'pages,', 'pages,pages', 'games,games', 'pages,remote,other', 'PAGES']) {
    assert.throws(() => takeJointConfig({ JOINT_FUNCTIONS: value }), /JOINT_FUNCTIONS/u, String(value));
  }
  const names = (value: string) => takeJointConfig({ JOINT_FUNCTIONS: value }).functions.map(({ name }) => name);
  assert.deepEqual(names('pages'), ['pages']);
  assert.deepEqual(names('remote'), ['remote']);
  assert.deepEqual(names('pages,remote'), ['pages', 'remote']);
  assert.deepEqual(names('remote, pages'), ['remote', 'pages']);
  assert.deepEqual(names('pages,remote,games'), ['pages', 'remote', 'games']);
});

test('Games has its own port, memory limits and explicit environment', () => {
  const config = takeJointConfig({
    ...pages, ...remote, JOINT_FUNCTIONS: 'remote,games', NODE_ENV: 'production',
    HOME: '/tmp', NODE_OPTIONS: '--inspect', OTHER_SECRET: 'secret', GAMES_UNKNOWN: 'ignored',
  });
  assert.deepEqual(config.functions[1], {
    name: 'games', port: 8082, memoryMb: 128, memoryCutMb: 256,
    env: { NODE_ENV: 'production', GAMES_PORT: '8082' },
  });
  const [games] = takeJointConfig({
    JOINT_FUNCTIONS: 'games', JOINT_GAMES_PORT: '8083', GAMES_PUBLIC_ORIGIN: 'https://games.example',
  }).functions;
  assert.deepEqual(games!.env, { GAMES_PORT: '8083', GAMES_PUBLIC_ORIGIN: 'https://games.example' });
});

test('the Games port cannot overlap an enabled function or the host health server', () => {
  const read = (extra: NodeJS.ProcessEnv) => takeJointConfig({ JOINT_FUNCTIONS: 'pages,remote,games', ...extra });
  for (const extra of [{ JOINT_HEALTH_PORT: '8082' }, { JOINT_PAGES_PORT: '8082' }, { REMOTE_PUBLIC_PORT: '8082' }]) {
    assert.throws(() => read(extra), /JOINT_GAMES_PORT is already used/u);
  }
  assert.doesNotThrow(() => read({ JOINT_FUNCTIONS: 'remote', JOINT_HEALTH_PORT: '8082' }));
});

test('each thread receives only its own settings', () => {
  const config = takeJointConfig({ ...pages, ...remote, JOINT_FUNCTIONS: 'pages,remote', TZ: 'UTC', OTHER_SECRET: 'x' });
  const env = Object.fromEntries(config.functions.map((entry) => [entry.name, entry.env]));
  assert.deepEqual(env.pages, { ...pages, TZ: 'UTC' });
  assert.deepEqual(env.remote, { ...remote, TZ: 'UTC' });
});

test('the settings of both functions leave the environment of the supervisor, enabled or not', () => {
  const env: NodeJS.ProcessEnv = { ...pages, ...remote, TRUSTED_PROXY_CIDRS: '10.0.0.0/8', JOINT_FUNCTIONS: 'pages', PATH: '/usr/bin' };
  takeJointConfig(env);
  assert.deepEqual(env, { JOINT_FUNCTIONS: 'pages', PATH: '/usr/bin' });
});

test('Pages alone needs no Remote setting and carries none', () => {
  const config = takeJointConfig({ ...pages, ...remote, JOINT_FUNCTIONS: 'pages' });
  assert.deepEqual(config.functions.map(({ name }) => name), ['pages']);
  assert.doesNotMatch(JSON.stringify(config), /remote/iu);
});

test('Remote still receives the names it must refuse itself', () => {
  const [entry] = takeJointConfig({ JOINT_FUNCTIONS: 'remote', REMOTE_TYPO: '1', TRUSTED_PROXY_CIDRS: '10.0.0.0/8' }).functions;
  assert.deepEqual(entry!.env, { REMOTE_TYPO: '1', TRUSTED_PROXY_CIDRS: '10.0.0.0/8' });
});

test('defaults follow the image layout and the memory limits of the design', () => {
  const config = takeJointConfig({ JOINT_FUNCTIONS: 'pages,remote' });
  assert.equal(config.healthPort, 9091);
  assert.deepEqual(config.functions.map(({ root, memoryMb, memoryCutMb, port }) => ({ root, memoryMb, memoryCutMb, port })), [
    { root: '/srv/pages', memoryMb: 448, memoryCutMb: 384, port: 8081 },
    { root: '/app', memoryMb: 256, memoryCutMb: 192, port: undefined },
  ]);
});

test('host settings are checked, and a refusal names the setting without its value', () => {
  const refused = (extra: Record<string, string>, name: RegExp) => assert.throws(
    () => takeJointConfig({ JOINT_FUNCTIONS: 'pages', ...extra }),
    (error: Error) => name.test(error.message) && !error.message.includes('leaked-value'),
  );
  refused({ JOINT_HEALTH_PORT: 'leaked-value' }, /JOINT_HEALTH_PORT/u);
  refused({ JOINT_PAGES_PORT: '70000' }, /JOINT_PAGES_PORT/u);
  refused({ JOINT_PAGES_MEMORY_MB: '127' }, /JOINT_PAGES_MEMORY_MB/u);
  refused({ JOINT_PAGES_ROOT: 'leaked-value' }, /JOINT_PAGES_ROOT/u);
  refused({ JOINT_TYPO: 'leaked-value' }, /JOINT_TYPO/u);
  refused({ JOINT_HEALTH_PORT: '8081' }, /JOINT_HEALTH_PORT/u);
});

test('the memory limit of a thread and the cut below it are settings, checked against each other', () => {
  const read = (extra: Record<string, string>) => {
    const [{ memoryMb, memoryCutMb }] = takeJointConfig({ JOINT_FUNCTIONS: 'pages', ...extra }).functions as [FunctionConfig];
    return [memoryMb, memoryCutMb];
  };
  assert.deepEqual(read({ JOINT_PAGES_MEMORY_MB: '640' }), [640, 576]);
  assert.deepEqual(read({ JOINT_PAGES_MEMORY_MB: '640', JOINT_PAGES_MEMORY_CUT_MB: '500' }), [640, 500]);
  assert.throws(() => read({ JOINT_PAGES_MEMORY_CUT_MB: '385' }), /JOINT_PAGES_MEMORY_CUT_MB must be a whole number from 64 to 384/u);
  assert.throws(() => read({ JOINT_PAGES_MEMORY_MB: '300', JOINT_PAGES_MEMORY_CUT_MB: '384' }), /JOINT_PAGES_MEMORY_CUT_MB/u);
});

test('a port of Remote, set or by default, is refused for the host and for Pages when Remote is enabled', () => {
  const read = (functions: string, extra: Record<string, string>) => () => takeJointConfig({ JOINT_FUNCTIONS: functions, ...extra });
  for (const name of ['JOINT_HEALTH_PORT', 'JOINT_PAGES_PORT']) {
    for (const extra of [
      { [name]: '8080' }, { [name]: '9090' },
      { [name]: '7001', REMOTE_PUBLIC_PORT: '7001' }, { [name]: '7002', REMOTE_HEALTH_PORT: '7002' },
    ]) assert.throws(read('pages,remote', extra), new RegExp(`${name} is already used by Remote`, 'u'));
    assert.doesNotThrow(read('pages', { [name]: '8080' }), 'Remote is off');
    assert.doesNotThrow(read('pages,remote', { [name]: '8080', REMOTE_PUBLIC_PORT: '7001' }), 'Remote has moved');
  }
  assert.throws(read('remote', { JOINT_HEALTH_PORT: '9090' }), /JOINT_HEALTH_PORT is already used by Remote/u);
});

test('a Pages setting the host does not know is reported by name', () => {
  const config = takeJointConfig({ ...pages, JOINT_FUNCTIONS: 'pages', PAGES_NEW_SETTING: 'leaked-value' });
  assert.deepEqual(config.unknown, ['PAGES_NEW_SETTING']);
  assert.doesNotMatch(JSON.stringify(config), /leaked-value/u);
});

// The list is written by hand so that no secret of another function can slip in.
// This keeps it equal to what the Pages server really reads.
test('the Pages list holds every variable the Pages server reads, and no other', () => {
  const server = fileURLToPath(new URL('../../../packages/pages/server/', import.meta.url));
  // Command-line tools and migrations run outside the server and have their own settings.
  const outside = /^(?:v1\/import-v0|v1\/migrations|comments\/migrate|v1\/.*-cli|.*\/cli)/u;
  const sources = readdirSync(server, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !outside.test(file))
    .map((file) => readFileSync(join(server, file), 'utf8')).join('\n');
  const read = new Set<string>();
  for (const [, name] of sources.matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/gu)) read.add(name!);
  for (const [, name] of sources.matchAll(/'((?:PAGES_V1_S3|S3)_[A-Z_]+)'/gu)) read.add(name!);
  assert.deepEqual([...pagesVariables].sort(), [...read].sort());
});
