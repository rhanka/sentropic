import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { noteFailure, retryRead } from '../server/comments/read-retry.ts';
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
  const blocker = createCommentsPgDriver(process.env.DATABASE_URL);
  t.after(blocker.close);
  const lock = 'pages/driver-cancel';
  await blocker.withAdvisoryLock(lock, () => assert.rejects(
    driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 200 },
      (s) => s.execute({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', values: [lock] })), { code: '57014' }));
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

test('the comments driver recovers when PostgreSQL times out a checked-out idle transaction', live, async (t) => {
  const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
  t.after(close);
  const admin = createCommentsPgDriver(process.env.DATABASE_URL);
  t.after(admin.close);
  const options = { isolation: 'serializable', readOnly: true, deadlineMs: 5000 } as const;
  await assert.rejects(driver.transaction(options, async (session) => {
    const { rows: [{ pid }] } = await session.execute({
      text: "SELECT pg_backend_pid() AS pid, set_config('idle_in_transaction_session_timeout', '100ms', true)", values: [],
    });
    await admin.driver.transaction(options, async (observer) => {
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        const { rows: [{ present }] } = await observer.execute({ text: `SELECT EXISTS (
          SELECT FROM pg_stat_activity WHERE pid = $1) AS present`, values: [pid] });
        if (!present) return;
        await observer.execute({ text: 'SELECT pg_stat_clear_snapshot()', values: [] });
        await delay(20);
      }
      assert.fail('PostgreSQL did not time out the idle transaction');
    });
    return session.execute({ text: 'SELECT 1', values: [] });
  }), /not queryable|terminat|idle-in-transaction/i);
  assert.equal(await readOne(driver), 1);
});

test('a read that ran out of time in PostgreSQL is made again, wherever the deadline fell',
  { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL', timeout: 60_000 }, async (t) => {
    const { driver, close, withAdvisoryLock } = createCommentsPgDriver(process.env.DATABASE_URL);
    t.after(close);
    await readOne(driver);
    const log = t.mock.method(console, 'error', () => undefined);
    type Session = Parameters<Parameters<typeof driver.transaction>[1]>[0];
    const lock = 'pages-comments-driver-deadline';
    const select = (session: Session) => session.execute({ text: 'SELECT 1', values: [] });
    const moments: Record<string, (session: Session) => Promise<unknown>> = {
      'during a query': async (session) => {
        await session.execute({ text: "SET LOCAL statement_timeout = '1ms'", values: [] });
        return session.execute({ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', values: [lock] });
      },
      'between two queries': async (session) => { await select(session); t.mock.timers.tick(100); return select(session); },
      'after the last query': async (session) => { await select(session); t.mock.timers.tick(100); },
    };
    const readOf = (operation: (session: Session) => Promise<unknown>, slow: number, mockClock: boolean) => {
      let runs = 0;
      const read = async () => {
        runs += 1;
        const advancesClock = mockClock && runs <= slow;
        if (advancesClock) t.mock.timers.enable({ apis: ['setTimeout'] });
        try {
          await noteFailure(() => driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 100 },
            runs <= slow ? operation : async () => undefined));
          return new Response();
        } catch (error) {
          const { constructor, message, code, condition } = error as Error & { code?: string; condition?: string };
          t.diagnostic(`${constructor.name} code=${code} condition=${condition} ${message}`);
          return new Response(null, { status: 503 });
        } finally {
          if (advancesClock) t.mock.timers.reset();
        }
      };
      return { read, runs: () => runs };
    };
    await withAdvisoryLock(lock, async () => {
      for (const [moment, operation] of Object.entries(moments)) {
        const mockClock = moment !== 'during a query';
        const once = readOf(operation, 1, mockClock);
        assert.equal((await retryRead(once.read)).status, 200, moment);
        assert.equal(once.runs(), 2, moment);
        const always = readOf(operation, 9, mockClock);
        assert.equal((await retryRead(always.read)).status, 503, moment);
        assert.equal(always.runs(), 3, moment);
        const { sqlState, condition } = JSON.parse(String(log.mock.calls.at(-1)?.arguments[0]));
        assert.ok(sqlState === '57014' || condition === 'timeout', `the log says why: ${moment}`);
      }
    });
  });

test('a COMMIT that ends after the deadline keeps its unknown outcome', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = fakeClient(async (text: string) => { if (text === 'COMMIT') t.mock.timers.tick(20); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client));
  const error = await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 20 }, async () => 'ok').catch((e: unknown) => e);
  assert.deepEqual([(error as { phase?: string }).phase, (error as { outcome?: string }).outcome], ['commit', 'unknown']);
});
