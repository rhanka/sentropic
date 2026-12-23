import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCommentsPgDriver, createDriverWithPool } from '../server/comments/driver.ts';
import type { CommentsPgPool, CommentsPgClient } from '../server/comments/driver.ts';

const fakePool = (client: CommentsPgClient, onControl?: (q: string[]) => void): CommentsPgPool => ({
  connect: async () => client,
  query: async (text: string) => { onControl?.([text]); return { rows: [] }; },
  end: async () => {},
});

const fakeClient = (query: CommentsPgClient['query']): CommentsPgClient & { queries: string[]; released: unknown } => {
  const c = { processID: 7, queries: [] as string[], released: undefined as unknown,
    query: async (text: string, values?: readonly unknown[]) => { c.queries.push(text); return query(text, values); },
    release: (destroy?: boolean) => { c.released = destroy ?? false; } };
  return c;
};

test('an expired deadline rolls back and releases the session', async () => {
  const cancels: string[] = [];
  const client = fakeClient(async () => { await new Promise((r) => setTimeout(r, 60)); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client, (q) => cancels.push(...q)));
  await assert.rejects(driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 10 }, (s) => s.execute({ text: 'SELECT 1', values: [] })), /deadline expired/);
  assert.ok(client.queries.includes('ROLLBACK'));
  assert.equal(client.released, true);
  assert.ok(cancels.some((q) => q.includes('pg_cancel_backend')));
});

test('a failed commit reports an unknown outcome', async () => {
  const client = fakeClient(async (text: string) => { if (text === 'COMMIT') throw new Error('connection lost'); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client));
  const error = await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 5000 }, async () => 'ok').catch((e: unknown) => e);
  assert.equal((error as { phase?: string }).phase, 'commit');
  assert.equal((error as { outcome?: string }).outcome, 'unknown');
  assert.ok(client.queries.includes('ROLLBACK'));
  assert.equal(client.released, false);
});

test('live PostgreSQL 17 round-trip over DATABASE_URL', { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async () => {
  const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
  try {
    const out = await driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 5000 }, (s) => s.execute({ text: 'SELECT 1 AS one', values: [] }));
    assert.equal(out.rows[0]?.['one'], 1);
  } finally { await close(); }
});

const live = { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' };
const connectionLost = 'Pages comments database connection failed';

type Driver = ReturnType<typeof createCommentsPgDriver>['driver'];
const readOne = async (driver: Driver) => {
  const out = await driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 5000 },
    (s) => s.execute({ text: 'SELECT 1 AS one', values: [] }));
  return out.rows[0]?.['one'];
};

const logged = async (logs: string[], count: number) => {
  for (let i = 0; i < 100 && logs.length < count; i += 1) await delay(20);
};

// PostgreSQL behind a port that can go down and come back, as clients see a restart.
async function restartable(t: TestContext, databaseUrl: string) {
  const target = new URL(databaseUrl);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => { sockets.delete(socket); peer.destroy(); });
      socket.pipe(peer);
    }
  });
  const up = async (port = 0) => { server.listen(port, '127.0.0.1'); await once(server, 'listening'); };
  const down = async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  await up();
  t.after(() => server.listening ? down() : undefined);
  const { port } = server.address() as AddressInfo;
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return { url: url.href, down, up: () => up(port) };
}

// An 'error' event without a listener is an uncaught exception: it stops Pages, and it fails these tests.
test('a PostgreSQL restart does not stop the process and the next request works', live, async (t) => {
  const database = await restartable(t, process.env.DATABASE_URL!);
  const logs: string[] = [];
  const { driver, close, withAdvisoryLock } = createCommentsPgDriver(database.url, (message) => logs.push(message));
  t.after(close);
  // An expired deadline opens the control pool and leaves its connection idle.
  await assert.rejects(driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 200 },
    (s) => s.execute({ text: 'SELECT pg_sleep(30)', values: [] })));
  // Two idle connections: the lock checks one out, the other stays idle.
  assert.deepEqual(await Promise.all([readOne(driver), readOne(driver)]), [1, 1]);
  await withAdvisoryLock('pages/driver-restart', async () => {
    await database.down();
    // One line per idle connection lost, main and control: no address, credential or content.
    await logged(logs, 2);
    await assert.rejects(readOne(driver));
  });
  assert.deepEqual(logs, [connectionLost, connectionLost]);
  await database.up();
  assert.equal(await readOne(driver), 1);
});

test('an idle connection ended by the server is replaced', live, async (t) => {
  const url = new URL(process.env.DATABASE_URL!);
  const name = `pages-driver-${process.pid}`;
  url.searchParams.set('application_name', name);
  const logs: string[] = [];
  const { driver, close } = createCommentsPgDriver(url.href, (message) => logs.push(message));
  t.after(close);
  const admin = createCommentsPgDriver(process.env.DATABASE_URL);
  t.after(admin.close);
  assert.equal(await readOne(driver), 1);
  const ended = await admin.driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 5000 },
    (s) => s.execute({ text: 'SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity WHERE application_name=$1', values: [name] }));
  assert.deepEqual(ended.rows, [{ ended: true }]);
  await logged(logs, 1);
  assert.deepEqual(logs, [connectionLost]);
  assert.equal(await readOne(driver), 1);
});
