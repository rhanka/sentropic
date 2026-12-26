import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { checkGames, checkPages, createHealthServer } from '../src/health.ts';
import type { FunctionSpec } from '../src/protocol.ts';
import { createSupervisor, defaultTimings } from '../src/supervisor.ts';
import { freePort, quick, until } from './fixtures/host.ts';

const request = (port: number, path: string) => new Promise<string>((resolve, reject) => {
  get({ host: '127.0.0.1', port, path, agent: false, signal: AbortSignal.timeout(500) }, (res) => {
    let body = '';
    res.setEncoding('utf8').on('data', (chunk) => { body += chunk; });
    res.on('end', () => resolve(body)).on('error', reject);
  }).on('error', reject);
});

async function run(t: TestContext, mode: string, { group = false, memoryCutMb = 256, remoteDown = false, startMs = 500 } = {}) {
  const port = await freePort();
  const remotePort = await freePort();
  const descendantPort = group ? await freePort() : undefined;
  const env = { MODE: mode, PORT: String(port), ...(descendantPort ? { DESCENDANT_PORT: String(descendantPort) } : {}) };
  const logs: string[] = [];
  const remote: FunctionSpec = {
    name: 'remote', entry: new URL('./fixtures/stand-in.ts', import.meta.url), data: { root: '/unused', port: remotePort },
    env: remoteDown ? { STAND_IN_START: 'refuse' } : {},
    memoryMb: 256, memoryCutMb: 192, stopGraceMs: 500, check: (target) => checkPages(target, 80),
  };
  const games: FunctionSpec = {
    name: 'games', kind: 'process', entry: new URL('./fixtures/games-process.ts', import.meta.url),
    env, memoryMb: 128, memoryCutMb, stopGraceMs: 250, check: (target) => checkGames(target, 80),
  };
  const supervisor = createSupervisor([remote, games], {
    timings: {
      ...quick, startMs, silenceMs: 180, gamesRetryMs: 250,
      restartDelaysMs: mode === 'crash-after-listening' ? [1_000] : [30, 60, 90],
    },
    log: (line) => logs.push(line),
  });
  t.after(() => supervisor.stop());
  supervisor.start();
  const status = () => supervisor.status().games!;
  const gamesReady = () => until('Games serving', () => status().ready);
  const remoteReady = () => until('Remote serving', () => supervisor.ready());
  return { supervisor, status, gamesReady, remoteReady, port, descendantPort, logs, env };
}

async function healthStatus(t: TestContext, supervisor: ReturnType<typeof createSupervisor>, path: string) {
  const server = createHealthServer(supervisor).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(500) });
  await response.arrayBuffer();
  return response.status;
}

test('readiness returns 503 when Games serves and Remote is down', async (t) => {
  const host = await run(t, 'serve', { remoteDown: true });
  await host.gamesReady();
  await until('Remote refused', () => host.supervisor.status().remote!.state === 'refused');
  assert.equal(await healthStatus(t, host.supervisor, '/readyz'), 503);
});

test('startup returns 200 when Remote is ready and Games is still starting', async (t) => {
  const host = await run(t, 'loop', { startMs: 2_000 });
  await host.remoteReady();
  assert.equal(await healthStatus(t, host.supervisor, '/startupz'), 200);
  assert.equal(host.status().state, 'starting');
});

test('a Games descendant allocation triggers the process group RSS cut', async (t) => {
  const host = await run(t, 'serve', { group: true, memoryCutMb: 160 });
  await host.gamesReady();
  const port = host.descendantPort!;
  await until('Games descendant starts', () => request(port, '/').then(() => true, () => false));
  await request(port, '/fill');
  await until('process group memory restart', () => host.status().lastRestart === 'memory');
  assert.ok(host.status().rss!.peakMb >= 160);
});

test('Games inherits only its own environment, and resident Buffers cause a restart', async (t) => {
  const host = await run(t, 'serve', { memoryCutMb: 96 });
  await host.gamesReady();
  const info = JSON.parse(await request(host.port, '/env'));
  assert.deepEqual(info.env, host.env);
  assert.notEqual(info.pid, process.pid);
  assert.deepEqual(info.args, ['--max-old-space-size=128']);
  await request(host.port, '/fill');
  await until('memory restart', () => host.status().lastRestart === 'memory');
  await host.gamesReady();
  assert.ok(host.status().rss!.peakMb >= 96);
  assert.equal(host.supervisor.heap().games, undefined);
  assert.notEqual(JSON.parse(await request(host.port, '/env')).pid, info.pid);
  assert.equal(host.supervisor.status().remote!.restarts, 0);
});

for (const mode of ['crash', 'loop', 'silent']) {
  test(`Remote keeps the host healthy when Games is ${mode}`, async (t) => {
    const host = await run(t, mode);
    await host.remoteReady();
    assert.equal(host.supervisor.started(), true);
    await until('Games restarted', () => host.status().lastRestart !== undefined);
    assert.equal(host.status().lastRestart, { crash: 'failure', loop: 'start', silent: 'silence' }[mode]);
    assert.equal(host.supervisor.ready(), true);
    assert.equal(host.supervisor.status().remote!.restarts, 0);
  });
}

test('the fifth failure starts a cooldown that repeats and is cancelled by shutdown', async (t) => {
  const host = await run(t, 'crash');
  assert.equal(defaultTimings.gamesRetryMs, 600_000);
  await until('fifth failure', () => host.status().restarts === 5);
  const retry = host.status().nextRetryAt!;
  assert.ok(Date.parse(retry) > Date.now());
  await until('failed cooldown retry', () => host.status().restarts === 6);
  assert.ok(Date.parse(host.status().nextRetryAt!) > Date.parse(retry));
  assert.deepEqual(host.logs.flatMap((line) => /restart in (\d+) ms/u.exec(line)?.[1] ?? []),
    ['30', '60', '90', '90', '250', '250']);
  assert.equal(await host.supervisor.stop(), true);
  assert.equal(host.status().nextRetryAt, undefined);
  assert.equal(host.status().state, 'stopped');
});

for (const mode of ['serve', 'ignore-stop', 'crash-after-listening']) {
  test(`the Games process group ends on ${mode}`, async (t) => {
    const host = await run(t, mode, { group: true });
    await host.gamesReady();
    const port = host.descendantPort!;
    const descendantAlive = () => request(port, '/').then(() => true, () => false);
    await until('Games descendant starts', descendantAlive);
    if (mode === 'crash-after-listening') {
      await request(host.port, '/crash');
      await until('Games leader exits', () => host.status().restarts === 1);
      await until('Games descendant exits after the leader crash', async () => !await descendantAlive());
      assert.equal(await host.supervisor.stop(), true);
    } else {
      assert.equal(await host.supervisor.stop(), mode === 'serve');
    }
    await until('Games descendant exits', async () => !await descendantAlive());
  });
}
