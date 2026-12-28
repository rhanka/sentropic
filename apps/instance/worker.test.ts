import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createRelay } from './relay.ts';
import { serveWorker } from './worker.ts';

const path = () => '/tmp/' + randomUUID();
const service = { handler() {}, async ready() { return true; }, stop() {}, async close() {} };

test('SIGTERM exits 1 when worker cleanup stalls past the socket drain and cleanup budget', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { mock } from 'node:test';
    import { serveWorker } from '${new URL('./worker.ts', import.meta.url).href}';
    mock.timers.enable({ apis: ['setTimeout'] });
    await serveWorker({ socketPath: process.argv[1], service: {
      stop() {}, async close() {
        mock.timers.tick(9_999);
        console.log('waiting');
        mock.timers.tick(1);
        await new Promise(() => {});
      }
    } });
    process.kill(process.pid, 'SIGTERM');
  `, path()], { encoding: 'utf8', timeout: 3000 });
  assert.ifError(child.error);
  assert.equal(child.stdout.trim(), 'waiting');
  assert.equal(child.status, 1, child.stderr);
});

test('worker refuses a file and a live socket, sets 0660 and closes once', async t => {
  const socketPath = path();
  await writeFile(socketPath, 'keep', { flag: 'wx' });
  await assert.rejects(serveWorker({ socketPath, service }), /foreign/);
  assert.equal(await readFile(socketPath, 'utf8'), 'keep');
  await unlink(socketPath);
  const events: string[] = [];
  const started = Promise.withResolvers<void>();
  const worker = await serveWorker({ socketPath, drainMs: 50, service: {
    ...service, handler() { started.resolve(); },
    stop() { events.push('stop'); }, async close() { events.push('close'); }
  } });
  t.after(worker.close);
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o660);
  await assert.rejects(serveWorker({ socketPath, service }), /already listening/);
  const req = request({ socketPath, agent: false });
  const aborted = once(req, 'error');
  req.end();
  await started.promise;
  const closing = worker.close();
  assert.equal(closing, worker.close());
  assert.deepEqual(events, ['stop']);
  await Promise.all([closing, aborted]);
  assert.deepEqual(events, ['stop', 'close']);
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
});

test('SIGKILL interrupts a POST, restart clears stale socket without replay, SIGTERM drains', async t => {
  const socketPath = path();
  const script = `
    import { serveWorker } from '${new URL('./worker.ts', import.meta.url).href}';
    let count = 0;
    await serveWorker({ socketPath: process.argv[1], service: {
      async ready() { return true; },
      handler(req, res) {
        res.write(req.method + ++count);
        process.once('message', () => res.end('done'));
      },
      stop() { process.send('stop'); },
      async close() { process.send('close'); process.disconnect(); }
    } });
    process.send('ready');
  `;
  async function start() {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, socketPath],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
    assert.deepEqual((await once(child, 'message'))[0], 'ready');
    return child;
  }
  const first = await start();
  const relay = createRelay({ socketPath, connections: 2, bufferKiB: 64 });
  const host = createServer(relay.handler);
  const frontend = path();
  await once(host.listen(frontend), 'listening');
  t.after(async () => { host.close(); host.closeAllConnections(); await relay.close(); });
  async function post() {
    const req = request({ socketPath: frontend, method: 'POST', agent: false });
    req.end('data');
    const [res] = await once(req, 'response');
    return res;
  }
  const interrupted = await post();
  assert.equal(String((await once(interrupted, 'data'))[0]), 'POST1');
  const aborted = once(interrupted, 'aborted');
  const exit = once(first, 'exit');
  first.kill('SIGKILL');
  await Promise.all([aborted, exit]);
  assert.equal((await post()).statusCode, 503);
  const second = await start();
  const response = await post();
  assert.equal(String((await once(response, 'data'))[0]), 'POST1');
  const events: unknown[] = [];
  second.on('message', event => events.push(event));
  const stopped = once(second, 'message');
  const exited = once(second, 'exit');
  second.kill('SIGTERM');
  await stopped;
  assert.deepEqual(events, ['stop']);
  const end = once(response, 'end');
  second.send('finish');
  await end;
  assert.equal(response.complete, true);
  assert.equal((await exited)[0], 0);
  assert.deepEqual(events, ['stop', 'close']);
});
