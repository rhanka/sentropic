import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Pool } from 'pg';
import { ACTIVATION_MAX_TTL_SECONDS, createPostgresActivationStore } from '../src/adapters/postgres-activation.js';
import { createTicketService, type TicketRecord } from '../src/content/grants.js';

if (!process.env['DATABASE_URL']) throw new Error('Use make test-artifacts-integration');
const pool = new Pool({ connectionString: process.env['DATABASE_URL'] });
const store = createPostgresActivationStore({ pool, namespace: 'app:test' });
const foreign = createPostgresActivationStore({ pool, namespace: 'radar:test' });
const binding = { subjectId: 'alice', artifactId: 'a', releaseId: 'r', channel: 'stable' as const };
const expected = {
  ...binding, nonceDigest: 'ab'.repeat(32), sessionId: 'session',
  profileDigest: 'cd'.repeat(32), policyRevision: 'p1', targetOrigin: 'https://a.example.test',
};
const dbNowSql = 'floor(extract(epoch FROM clock_timestamp()) * 1000)';
async function issue(id: string, ttl = 55_000, adapter = store) {
  const tickets = adapter.tickets;
  if (!tickets.issue) throw new Error('activation fixtures require database-clock issuance');
  const ticket = await tickets.issue({ ...binding, ticketId: id }, ttl);
  const flow = { ...expected, ticketId: id, flowId: id, expiresAt: ticket.expiresAt };
  await adapter.flows.put(flow);
  return { ticket, flow, input: { ticketId: id, flowId: id, expected } };
}
/** Seeds a ticket and its flow in one transaction from one database clock read: `issuedAgoMs`
 * backdates issuance, `liveMs` is the lifetime the 60s issuance CHECK allows. A record seeded with
 * `issuedAgoMs >= liveMs` is already due, so expiry needs no wait and no app clock. */
async function seed(id: string, options: { namespace?: string; issuedAgoMs?: number; liveMs?: number; flow?: boolean } = {}) {
  const { namespace = 'app:test', issuedAgoMs = 0, liveMs = 55_000, flow = true } = options;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO artifact_host.activation_namespaces(namespace) VALUES ($1) ON CONFLICT DO NOTHING', [namespace]);
    const { rows } = await client.query<{ generation: string; now_ms: string }>(
      `SELECT generation, ${dbNowSql}::bigint AS now_ms FROM artifact_host.activation_namespaces WHERE namespace=$1 FOR SHARE`, [namespace]);
    const issuedMs = Number(rows[0]!.now_ms) - issuedAgoMs;
    const expiresAt = issuedMs + liveMs;
    const ticket = { ...binding, ticketId: id, expiresAt };
    const flowRecord = { ...expected, ticketId: id, flowId: id, expiresAt };
    await client.query('INSERT INTO artifact_host.activation_tickets(namespace,generation,payload,issued_ms) VALUES ($1,$2,$3,$4)',
      [namespace, rows[0]!.generation, JSON.stringify(ticket), issuedMs]);
    if (flow) {
      await client.query('INSERT INTO artifact_host.browser_flows(namespace,generation,payload,ticket_expires_ms) VALUES ($1,$2,$3,$4)',
        [namespace, rows[0]!.generation, JSON.stringify(flowRecord), expiresAt]);
    }
    await client.query('COMMIT');
    return { ticket, flow: flowRecord, input: { ticketId: id, flowId: id, expected } };
  } catch (cause) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw cause;
  } finally { client.release(); }
}
async function worker() {
  const child = fork(new URL('./fixtures/activation-process.mjs', import.meta.url), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, ACTIVATION_NAMESPACE: 'app:test' },
  });
  const [ready] = await once(child, 'message');
  expect(ready).toMatchObject({ ready: true });
  return child;
}
let sequence = 0;
function call(child: ChildProcess, operation: string, payload: unknown): Promise<unknown> {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`worker exit ${code}`)); };
    const onMessage = (message: { id?: number; error?: string; result?: unknown }) => {
      if (message.id !== id) return;
      cleanup();
      if (message.error) reject(new Error(message.error)); else resolve(message.result);
    };
    const cleanup = () => { child.off('exit', onExit); child.off('message', onMessage); };
    child.on('exit', onExit);
    child.on('message', onMessage);
    child.send({ id, operation, payload });
  });
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.disconnect();
  await exited;
}
beforeAll(async () => {
  await pool.query('DROP SCHEMA IF EXISTS artifact_host CASCADE');
  await pool.query(readFileSync(new URL('../sql/0001_activation.sql', import.meta.url), 'utf8'));
});
afterAll(async () => {
  await pool.query('DROP SCHEMA IF EXISTS artifact_host CASCADE');
  await pool.end();
});

describe('shared PostgreSQL activation conformance', () => {
  it.each([-120_000, 120_000])('should issue and redeem a full 60s TTL with app clock skew %dms', async skew => {
    const appNow = Date.now() + skew;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(appNow);
    try {
      const service = createTicketService({ store: store.tickets, ttlSeconds: ACTIVATION_MAX_TTL_SECONDS,
        clock: () => Date.now(), ids: () => `skew-${skew}` });
      const issued = await service.issue(binding);
      const { rows } = await pool.query(`SELECT issued_ms, expires_ms,
        floor(extract(epoch FROM clock_timestamp()) * 1000) AS db_now
        FROM artifact_host.activation_tickets WHERE namespace=$1 AND ticket_id=$2`,
      ['app:test', issued.ticketId]);
      expect(Number(rows[0].expires_ms) - Number(rows[0].issued_ms)).toBe(60_000);
      expect(issued.expiresAt).toBe(Number(rows[0].expires_ms));
      // Both readings are database-clock facts: the record was stamped no later than the read and
      // its deadline is still ahead, whatever a ±120 s app clock or a stalled scheduler does.
      expect(Number(rows[0].db_now)).toBeGreaterThanOrEqual(Number(rows[0].issued_ms));
      expect(issued.expiresAt).toBeGreaterThan(Number(rows[0].db_now));
      const flow = { ...expected, flowId: issued.ticketId, ...issued };
      await store.flows.put(flow);
      expect(await store.consume({ ...issued, flowId: flow.flowId, expected }, async () => true))
        .toEqual({ ...binding, ...issued });
      const next = createTicketService({ store: store.tickets, ttlSeconds: 60,
        ids: () => `redeem-${skew}` });
      expect(await next.redeem((await next.issue(binding)).ticketId, binding)).toMatchObject(binding);
      const short = createTicketService({ store: store.tickets, ttlSeconds: 0.05,
        ids: () => `expired-skew-${skew}` });
      const expired = await short.issue(binding);
      await pool.query('SELECT pg_sleep(0.08)');
      await expect(short.redeem(expired.ticketId, binding)).rejects.toThrow('invalid ticket');
    } finally { clock.mockRestore(); }
  });

  it('should reproduce the flows.put failure mode and keep fixture deadlines on the database clock', async () => {
    // CI run 49932892773 surfaced as `invalid activation ticket` from flows.put, not at issuance:
    // the fixture deadline came from the app clock and the flow write ran once it was stale.
    const stale = await seed('stale-deadline', { issuedAgoMs: 60_000, liveMs: 30_000, flow: false });
    await expect(store.flows.put({ ...expected, flowId: 'stale-deadline', ticketId: 'stale-deadline',
      expiresAt: stale.ticket.expiresAt })).rejects.toThrow('invalid activation ticket');
    // issue() therefore takes its deadline from the clock that enforces it, never from Date.now().
    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow - 120_000);
    try {
      const { ticket, flow } = await issue('db-clock-seed');
      expect(await store.tickets.peek(ticket.ticketId)).toEqual(ticket);
      expect(await store.flows.peek(flow.flowId)).toEqual(flow);
    } finally { clock.mockRestore(); }
  });

  it.each([0, -1, 60_001, 1.5, NaN])('should reject an invalid database issuance TTL %s', async ttlMs => {
    await expect(store.tickets.issue!({ ...binding, ticketId: 'invalid-ttl' }, ttlMs)).rejects.toThrow('lifetime');
  });

  it('should survive two OS-process restarts, race once and deny replay', async () => {
    let a = await worker();
    let b = await worker();
    const seeded = { ...binding, ticketId: 'process-race' };
    const flow = { ...expected, flowId: 'process-race', ticketId: 'process-race' };
    const input = { ticketId: 'process-race', flowId: 'process-race', expected };
    try {
      expect(a.pid).not.toBe(b.pid);
      // The worker issues at the database clock, as the host does, and returns the record it wrote.
      const ticket = await call(a, 'issue', { ticket: seeded, flow, ttlMs: 55_000 }) as TicketRecord;
      await Promise.all([stop(a), stop(b)]);
      a = await worker(); b = await worker();
      const results = await Promise.all([call(a, 'consume', input), call(b, 'consume', input)]);
      expect(results.filter(Boolean)).toEqual([ticket]);
      await Promise.all([stop(a), stop(b)]);
      a = await worker(); b = await worker();
      expect(await call(a, 'consume', input)).toBeNull();
      expect(await call(b, 'consume', input)).toBeNull();
    } finally { await Promise.all([stop(a), stop(b)]); }
  });

  it('should roll back a process crash before commit and deny retry after committed crash', async () => {
    let a = await worker();
    const b = await worker();
    try {
      const before = await issue('crash-before');
      await expect(call(a, 'crash-before-commit', before.input)).rejects.toThrow('worker exit 92');
      expect(await call(b, 'consume', before.input)).toEqual(before.ticket);
      a = await worker();
      const after = await issue('crash-after');
      await expect(call(a, 'crash-after-commit', after.input)).rejects.toThrow('worker exit 93');
      expect(await call(b, 'consume', after.input)).toBeNull();
      const fresh = await issue('crash-recovery');
      expect(await call(b, 'consume', fresh.input)).toEqual(fresh.ticket);
    } finally { await Promise.all([stop(a), stop(b)]); }
  });

  it('should preserve immutable IDs and isolate namespaces', async () => {
    const { ticket, flow } = await issue('immutable');
    await expect(store.tickets.put({ ...ticket, subjectId: 'mallory' })).rejects.toThrow();
    await expect(store.flows.put({ ...flow, sessionId: 'other' })).rejects.toThrow();
    expect(await foreign.tickets.peek(ticket.ticketId)).toBeUndefined();
    expect(await foreign.flows.peek(flow.flowId)).toBeUndefined();
    await foreign.tickets.remove(ticket.ticketId);
    expect(await store.tickets.peek(ticket.ticketId)).toEqual(ticket);
    await expect(store.tickets.put({ ...ticket, ticketId: 'long', expiresAt: Date.now() + 120_000 }))
      .rejects.toThrow();
  });

  it('should preserve both records on every binding mismatch or denial', async () => {
    const { ticket, input } = await issue('bindings');
    for (const key of Object.keys(expected)) {
      const mismatch = { ...expected, [key]: key === 'channel' ? 'pinned' : 'different' };
      expect(await store.consume({ ...input, expected: mismatch }, async () => true)).toBeUndefined();
    }
    expect(await store.consume({ ...input, ticketId: 'other' }, async () => true)).toBeUndefined();
    expect(await store.consume(input, async () => false)).toBeUndefined();
    await expect(store.consume(input, async () => { throw new Error('authority unavailable'); }))
      .rejects.toThrow('authority unavailable');
    expect(await store.tickets.peek(input.ticketId)).toEqual(ticket);
    expect(await store.flows.peek(input.flowId)).toBeDefined();
    expect(await store.consume(input, async () => true)).toEqual(ticket);
    expect(await store.consume(input, async () => true)).toBeUndefined();
  });

  it('should reject cross-ticket bindings and flow deadlines beyond the ticket', async () => {
    const { flow } = await issue('association');
    await expect(store.flows.put({ ...flow, flowId: 'wrong-subject', subjectId: 'bob' })).rejects.toThrow();
    await expect(store.flows.put({ ...flow, flowId: 'long-flow', expiresAt: flow.expiresAt + 1 }))
      .rejects.toThrow();
  });

  it('should race atomically and release its only leased connection', async () => {
    const { input } = await issue('race');
    const single = new Pool({ connectionString: process.env['DATABASE_URL'], max: 1 });
    try {
      const adapter = createPostgresActivationStore({ pool: single, namespace: 'app:test' });
      const results = await Promise.all(Array.from({ length: 8 }, () =>
        adapter.consume(input, async ({ client }) => {
          await client.query('SELECT 1');
          return true;
        })));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(single.idleCount).toBe(1);
    } finally { await single.end(); }
  });

  it('should deny expired records even when cleanup has stopped', async () => {
    const { input } = await seed('expired', { issuedAgoMs: 60_000, liveMs: 30_000 });
    const { rows } = await pool.query('SELECT ticket_id FROM artifact_host.activation_tickets WHERE namespace=$1 AND ticket_id=$2', ['app:test', input.ticketId]);
    expect(rows).toHaveLength(1);
    expect(await store.tickets.peek(input.ticketId)).toBeUndefined();
    expect(await store.tickets.take(input.ticketId)).toBeUndefined();
    expect(await store.flows.peek(input.flowId)).toBeUndefined();
    expect(await store.consume(input, async () => true)).toBeUndefined();
  });

  it.each(['consume', 'take'])('should recheck DB-time expiry after the %s row lock wait', async operation => {
    const { input, ticket } = await seed(`delayed-${operation}`, { liveMs: 300 });
    const blocker = await pool.connect();
    const waiting = new Pool({ connectionString: process.env['DATABASE_URL'], application_name: 'upt-delayed', max: 1 });
    const adapter = createPostgresActivationStore({ pool: waiting, namespace: 'app:test' });
    let attempts = 0;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM artifact_host.browser_flows WHERE namespace=$1 AND flow_id=$2 FOR UPDATE', ['app:test', input.flowId]);
      const pending = operation === 'consume'
        ? adapter.consume(input, async () => { attempts++; return true; }) : adapter.tickets.take(input.ticketId);
      let locked = false;
      for (let i = 0; i < 30 && !locked; i++) {
        const { rows } = await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='upt-delayed' AND wait_event_type='Lock') AS locked");
        locked = rows[0].locked;
        if (!locked) await pool.query('SELECT pg_sleep(0.01)');
      }
      expect(locked).toBe(true);
      // The blocker waits for the seeded deadline itself, not for a guessed margin.
      await blocker.query(`SELECT pg_sleep(GREATEST(0::double precision, ($1::bigint - ${dbNowSql})::double precision / 1000))`, [ticket.expiresAt]);
      await blocker.query('COMMIT');
      expect(await pending).toBeUndefined();
      expect(attempts).toBe(0);
    } finally {
      await blocker.query('ROLLBACK'); blocker.release(); await waiting.end();
    }
  });

  it('should recheck expiry after an authority wait and preserve both expired records', async () => {
    const { input, ticket } = await seed('authority-expiry', { liveMs: 1_000 });
    let calls = 0;
    expect(await store.consume(input, async ({ client }) => {
      calls++;
      // The authority waits for the seeded deadline on the database clock, so the denial below is
      // decided after it and never by a guessed margin.
      await client.query(`SELECT pg_sleep(GREATEST(0::double precision, ($1::bigint - ${dbNowSql})::double precision / 1000))`, [ticket.expiresAt]);
      return true;
    })).toBeUndefined();
    expect(calls).toBe(1);
    const { rows } = await pool.query('SELECT ticket_id FROM artifact_host.activation_tickets WHERE namespace=$1 AND ticket_id=$2', ['app:test', input.ticketId]);
    expect(rows).toHaveLength(1);
  });

  it('should issue no grant when real PG commits but its acknowledgement is lost', async () => {
    const { input } = await issue('unknown-commit');
    const cookie: unknown[] = [];
    const uncertainPool = { async connect() {
      const client = await pool.connect();
      return {
        async query(sql: string, params?: unknown[]) {
          const result = await client.query(sql, params);
          if (sql === 'COMMIT') throw new Error('injected acknowledgement loss');
          return result;
        },
        release(destroy: boolean) { client.release(destroy); },
      };
    } } as unknown as Pool;
    const uncertain = createPostgresActivationStore({ pool: uncertainPool, namespace: 'app:test' });
    await expect(uncertain.consume(input, async () => true).then(result => cookie.push(result)))
      .rejects.toThrow('activation commit outcome unknown');
    expect(cookie).toEqual([]);
    expect(await store.consume(input, async () => true)).toBeUndefined();
  });

  it('should bound cleanup work over expired and invalidated records', async () => {
    const adapter = createPostgresActivationStore({ pool, namespace: 'cleanup:test' });
    for (let i = 0; i < 3; i++) await seed(`cleanup-expired-${i}`, { namespace: 'cleanup:test', issuedAgoMs: 60_000, liveMs: 30_000 });
    for (let i = 0; i < 3; i++) await issue(`cleanup-live-${i}`, 55_000, adapter);
    const other = await issue('foreign-cleanup', 55_000, foreign);
    // Time-expiry branch: these six rows are due because the database clock has passed their
    // deadline, so nothing here waits (CI run 49932892773 needed no deadline to seed them).
    let count = 0;
    for (let i = 0; i < 4; i++) {
      const removed = await adapter.cleanup(2);
      expect(removed.flows + removed.tickets).toBeLessThanOrEqual(2);
      count += removed.flows + removed.tickets;
    }
    expect(count).toBe(6);
    expect(await adapter.cleanup(2)).toEqual({ flows: 0, tickets: 0 });
    // Generation branch: the live records only become due with the closed-serving step, and the
    // deletion stays bounded to the same budget per call.
    await adapter.invalidate();
    count = 0;
    for (let i = 0; i < 4; i++) {
      const removed = await adapter.cleanup(2);
      expect(removed.flows + removed.tickets).toBeLessThanOrEqual(2);
      count += removed.flows + removed.tickets;
    }
    expect(count).toBe(6);
    expect(await foreign.tickets.peek(other.ticket.ticketId)).toEqual(other.ticket);
    await expect(adapter.cleanup(1001)).rejects.toThrow();
  });

  it('should invalidate a restored pre-consume snapshot before either replica serves', async () => {
    const namespace = 'restore:test';
    const adapter = createPostgresActivationStore({ pool, namespace });
    const live = await issue('restored-live', 55_000, adapter);
    const used = await issue('restored-used', 55_000, adapter);
    const expired = await seed('restored-expired', { namespace, issuedAgoMs: 60_000, liveMs: 30_000 });
    const backup = await pool.connect();
    try {
      // Logical PG snapshot retains original namespace, generation, issuance and payload bytes.
      await backup.query('CREATE TEMP TABLE ticket_backup AS SELECT * FROM artifact_host.activation_tickets WHERE namespace=$1', [namespace]);
      await backup.query('CREATE TEMP TABLE flow_backup AS SELECT * FROM artifact_host.browser_flows WHERE namespace=$1', [namespace]);
      await backup.query("CREATE TEMP TABLE publication_witness(id text PRIMARY KEY, denied boolean); INSERT INTO publication_witness VALUES ('accepted-publication',true)");
      expect(await adapter.consume(used.input, async () => true)).toEqual(used.ticket);
      await backup.query('BEGIN');
      await backup.query('DELETE FROM artifact_host.activation_tickets WHERE namespace=$1', [namespace]);
      await backup.query('INSERT INTO artifact_host.activation_tickets(namespace,generation,payload,issued_ms) SELECT namespace,generation,payload,issued_ms FROM ticket_backup');
      await backup.query('INSERT INTO artifact_host.browser_flows(namespace,generation,payload,ticket_expires_ms) SELECT namespace,generation,payload,ticket_expires_ms FROM flow_backup');
      await backup.query('COMMIT');
      // Prove the resurrection risk exists, then perform the mandatory closed-serving step.
      expect(await adapter.tickets.peek(used.ticket.ticketId)).toEqual(used.ticket);
      await adapter.invalidate();
      const replica = createPostgresActivationStore({ pool, namespace });
      for (const old of [live, used, expired]) {
        expect(await adapter.tickets.peek(old.ticket.ticketId)).toBeUndefined();
        expect(await replica.flows.peek(old.flow.flowId)).toBeUndefined();
        expect(await replica.consume(old.input, async () => true)).toBeUndefined();
      }
      expect((await backup.query('SELECT * FROM publication_witness')).rows)
        .toEqual([{ id: 'accepted-publication', denied: true }]);
      const revoked = await issue('post-restore-revoked', 55_000, adapter);
      expect(await replica.consume(revoked.input, async () => false)).toBeUndefined();
      const fresh = await issue('post-restore-fresh', 55_000, adapter);
      expect(await replica.consume(fresh.input, async () => true)).toEqual(fresh.ticket);
    } finally {
      await backup.query('ROLLBACK');
      await backup.query('DROP TABLE IF EXISTS ticket_backup,flow_backup,publication_witness');
      backup.release();
    }
  });

  it('should reject SQL binding mutation and fail closed when migration is absent', async () => {
    const { ticket } = await issue('sql-immutable');
    await expect(pool.query('UPDATE artifact_host.activation_tickets SET payload=$1 WHERE namespace=$2 AND ticket_id=$3',
      [JSON.stringify({ ...ticket, subjectId: 'mallory' }), 'app:test', ticket.ticketId])).rejects.toThrow('immutable');
    await pool.query('ALTER SCHEMA artifact_host RENAME TO activation_unavailable');
    try {
      await expect(store.tickets.peek(ticket.ticketId)).rejects.toThrow();
    } finally { await pool.query('ALTER SCHEMA activation_unavailable RENAME TO artifact_host'); }
  });
});
