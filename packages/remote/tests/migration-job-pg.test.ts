import { exerciseEnrollment } from './fixtures/enrollment-pg.ts';
import { createIdentity, Workstation } from './interop-gate/h2a-workstation.ts';
import { seedWorkspace } from './fixtures/identity-pg.ts';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime, siteKeys } from './fixtures/live/runtime.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { systemClock, type BrowserFrame, type BrowserRecord } from '../src/broker/protocol.ts';
import { RemoteBroker, type ChatMutation } from '../src/broker/broker.ts';
import type { LiveRuntime } from './fixtures/live/runtime.ts';
import { brokerClaimSql, brokerHeartbeatSql, createBrokerGeneration, type BrokerGenerationPool } from '../src/server/broker-generation.ts';
import { WebSocket } from 'ws';
import { fork } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import { once } from 'node:events';
import pg from 'pg';
import { parse } from 'yaml';
import { createLinuxQualifiedClock } from '../src/server/qualified-clock.ts';
import { createWorkspaceAuthority } from '../src/server/workspace-verifier.ts';
import { computeKeyFingerprint, controlStateRestrictSql, controlStatePermitSql, PgControlStateStore } from '../src/server/control-state-store.ts';
import { createEnrollmentStore } from '../src/server/enrollment-store.ts';

/**
 * Disposable-database witness for the migration Job probes (r4 review MAJOR-4:
 * the privilege and barrier evidence was text matching only). The reviewed
 * files are applied in the Job's order as the NON-SUPERUSER migration login
 * holding exactly the platform-stated grants (both owners pre-created, the
 * migration login a member of each, CREATE on the database) — the superuser
 * only creates the database and roles and inspects. The Job's REAL script
 * runs end to end in `make test-remote-db` (see
 * fixtures/migration-job-runner.ts); this file keeps the per-role connection
 * probes as the second layer, including the barrier guard's specific error
 * and the positive control (a valid caller after the predecessor barrier
 * inserts only `uncertain` outcomes).
 *
 * `make test-remote-db` starts a pinned PostgreSQL 17 container and exports
 * DATABASE_URL for the superuser. The file runs in its own database with its
 * own role names, so it never collides with the other live-DB test files.
 */

const superuserUrl = process.env.DATABASE_URL;
const skip = superuserUrl ? false : 'needs DATABASE_URL (run make test-remote-db)';
const sqlDir = new URL('../deploy/sql/', import.meta.url);
const stepUpSchema = readFileSync(new URL('step-up-schema.sql', sqlDir), 'utf8');
const auditSchema = readFileSync(new URL('audit-schema.sql', sqlDir), 'utf8');
const password = 'migration-job-probe';
const dbName = 'remote_migration_job_pg';

// Each live-DB test file binds its own role names, so parallel files never
// drop each other's roles (roles are cluster-wide, databases are not).
const suffix = 'mjp';
const writer = 'remote_audit_writer_' + suffix;
const app = 'remote_app_' + suffix;
const auditOwner = 'audit_owner_' + suffix;
const remoteOwner = 'remote_owner_' + suffix;
const migration = 'remote_migration_' + suffix;
const neighborSchema = 'fp_neighbor_' + suffix;
const identityTables = ['cm_tenant_memberships', 'cm_tenants', 'cm_workspace_members', 'cm_workspaces'].map((name) => 'cm_identity.' + name);

function bind(source: string): string {
  return source
    .replaceAll('remote_audit_writer', writer)
    .replaceAll('remote_app', app)
    .replaceAll('audit_owner', auditOwner)
    .replaceAll('remote_owner', remoteOwner);
}

const boundStepUp = bind(stepUpSchema);
const boundEnrollment = bind(readFileSync(new URL('enrollment.sql', sqlDir), 'utf8'));
const boundAudit = bind(auditSchema);
const boundIdentity = bind(readFileSync(new URL('identity-tenancy.sql', sqlDir), 'utf8'));

function url(role?: string, database = dbName): string {
  const target = new URL(superuserUrl!);
  target.pathname = '/' + database;
  if (role) {
    target.username = role;
    target.password = password;
  }
  return target.href;
}

async function connect(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

async function admin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url(undefined, 'postgres'));
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function inspect<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url());
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function asRole<T>(role: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url(role));
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** The migration login: a non-superuser holding exactly the platform-stated grants. */
async function asMigration<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  return asRole(migration, run);
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  // 42501 is insufficient_privilege. Any other code means the statement failed
  // for an unrelated reason, which would not witness a grant.
  assert.equal(failure.code, '42501', capability + ' failed with ' + failure.code + ': ' + failure.message);
  return true;
}

/** A fresh database; roles are cluster-wide, so they are dropped too. */
async function resetDatabase(): Promise<void> {
  await admin(async (client) => {
    await client.query(`drop database if exists ${dbName} with (force)`);
    for (const role of [writer, app, auditOwner, remoteOwner, migration]) {
      await client.query(`drop role if exists ${role}`);
    }
    await client.query(`create database ${dbName}`);
  });
}

/**
 * The platform preconditions (see the platform request): both NOLOGIN owner
 * roles and the three LOGIN roles exist before the Job runs, the migration
 * login is a member of each owner (inherit, no admin option) and may create
 * schemas. No superuser, no CREATEROLE.
 */
async function ensurePlatformRoles(): Promise<void> {
  await admin(async (client) => {
    await client.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = '${remoteOwner}') then
        create role ${remoteOwner} nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = '${auditOwner}') then
        create role ${auditOwner} nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = '${migration}') then
        create role ${migration} login password '${password}';
      end if;
      if not exists (select 1 from pg_roles where rolname = '${writer}') then
        create role ${writer} login password '${password}';
      end if;
      if not exists (select 1 from pg_roles where rolname = '${app}') then
        create role ${app} login password '${password}';
      end if;
    end $$;`);
    await client.query(`grant ${remoteOwner} to ${migration}`);
    await client.query(`grant ${auditOwner} to ${migration}`);
    await client.query(`grant create on database ${dbName} to ${migration}`);
  });
}

/** A seeded neighbor schema for the fingerprint sensitivity control. */
async function seedNeighbor(): Promise<void> {
  await inspect(async (client) => {
    await client.query(`create schema if not exists ${neighborSchema}`);
    await client.query(`create table if not exists ${neighborSchema}.t (id bigint primary key, note text)`);
    await client.query(`create or replace function ${neighborSchema}.f() returns integer language sql immutable as $$ select 1 $$`);
  });
}

/**
 * The Job's apply order, on a fresh database. The reviewed files are applied
 * as the non-superuser migration login — the same grant posture the Job runs
 * with — so a missing platform grant fails here, not in production.
 */
async function setup(): Promise<void> {
  await resetDatabase();
  await ensurePlatformRoles();
  await seedNeighbor();
  await asMigration(async (client) => {
    await client.query(boundStepUp);
    await client.query(boundAudit);
    await client.query(boundEnrollment);
    await client.query(boundIdentity);
  });
}

const health = async (live: LiveRuntime, path: string) =>
  fetch(`http://127.0.0.1:${live.healthPort}/${path}`);

async function eventually(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, message);
    await sleep(100);
  }
}

async function site(t: TestContext, brokerGenerationPool?: BrokerGenerationPool) {
  const live = await liveRuntime(t, {}, { app: url(app), writer: url(writer) }, {
    clock: systemClock, qualifiedClock: undefined, brokerGeneration: undefined, brokerGenerationPool, controlStateStore: undefined,
  });
  await eventually(async () => !(await (await health(live, 'healthz/control')).json()).brokerFencePending,
    'the real seven-second predecessor barrier did not complete');
  return live;
}

// Drive the production claim, watchdog, barrier and heartbeat on exact ticks.
// Only the clock is synthetic. The runtime owns its real PostgreSQL stores.
async function timedSite(t: TestContext, brokerGenerationPool?: BrokerGenerationPool, keys?: ReturnType<typeof siteKeys>,
  previousCookie?: string) {
  const clock = new Clock();
  let bootOffset = 0;
  let suspended = 0;
  // The Linux monotonic clock excludes sleep. BOOTTIME and UTC include it.
  Object.assign(clock, { monotonicMs: () => clock.now() - suspended });
  const live = await liveRuntime(t, { REMOTE_UI_DIST_DIR: 'src/ui/shell' }, { app: url(app), writer: url(writer) }, {
    clock, brokerGeneration: undefined, brokerGenerationPool, controlStateStore: undefined,
    qualifiedClock: { sample: () => ({ bootTimeMs: clock.now() + bootOffset, utcMs: clock.now(), utcErrorBoundMs: 0 }) },
  }, keys, previousCookie);
  const status = async () => (await health(live, 'healthz/control')).json();
  const ready = async () => (await health(live, 'readyz/control')).status;
  async function beat(ms = 2_000) {
    clock.advance(ms);
    await eventually(async () => (await status()).brokerGenerationConfirmedAgeMs === 0, 'no heartbeat confirmation');
  }
  async function activate() {
    for (let i = 0; i < 4; i++) await beat();
    await eventually(async () => !(await status()).brokerFencePending, 'no watermark');
    assert.equal(await ready(), 200);
  }
  return { live, clock, status, ready, beat, activate,
    jump: (ms: number) => { bootOffset += ms; }, suspend: (ms: number) => { suspended += ms; } };
}

async function controlledSite(t: TestContext, pool?: BrokerGenerationPool) {
  await setup();
  const site = await timedSite(t, pool);
  const { live, clock } = site;
  await site.activate();
  const { tenantId, ownerUserId: userId } = live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const desk = await workstation(t, live, ['s1']);
  const phone = await tab(t, live, 's1');
  phone.credit();
  await desk.opening();
  async function acquire() {
    const challenge = await phone.startCeremony();
    assert.equal((await live.request(live.provider.approve(challenge.location, clock.now()))).status, 303);
    const grant = await phone.retry(challenge.id);
    assert.equal(grant.state, 'granted');
    return Number(grant.epoch);
  }
  return { ...site, desk, phone, acquire, epoch: await acquire() };
}

async function blockedBackend(actor: pg.Client, previous = 0) {
  let pid = 0;
  await eventually(async () => {
    await actor.query('select pg_stat_clear_snapshot()');
    // The discarded backend may still hold the tuple lock ahead of its retry.
    const result = await actor.query(`select pid from pg_stat_activity
      where query = $1 and pid <> $2 and pg_blocking_pids(pid) && array[pg_backend_pid(), $2]`, [brokerHeartbeatSql, previous]);
    pid = result.rows[0]?.pid;
    return !!pid;
  }, 'the heartbeat must reach PostgreSQL and wait on the other actor');
  return pid;
}

async function blockHeartbeat(clock: Clock, during: (actor: pg.Client, pid: number) => Promise<void>) {
  await asRole(app, async actor => {
    await actor.query('begin');
    await actor.query('select * from remote.v1_control_state for update');
    clock.advance(2_000);
    await during(actor, await blockedBackend(actor));
    await actor.query('commit');
  });
}

async function silence(seconds: number, during: (client: pg.Client) => Promise<void>, entry = false) {
  await inspect(async client => {
    const tables = await client.query<{ name: string }>(`select format('%I.%I', schemaname, tablename) as name
      from pg_tables where schemaname not in ('pg_catalog', 'information_schema') order by 1`);
    await client.query('begin');
    const names = entry ? ['remote.cme_enrolments'] : tables.rows.map(row => row.name);
    await client.query(`lock table ${names.join(',')} in access exclusive mode`);
    const end = Date.now() + seconds * 1_000;
    try {
      await during(client);
      await sleep(Math.max(0, end - Date.now()));
    } finally { await client.query('commit'); }
  });
}

async function take(t: TestContext, live: LiveRuntime) {
  const phone = await tab(t, live, 's1');
  const challenge = await phone.startCeremony();
  assert.equal((await live.request(live.provider.approve(challenge.location, Date.now()))).status, 303);
  const grant = await phone.retry(challenge.id);
  assert.equal(grant.state, 'granted');
  let sequence = 0;
  return () => phone.type(Number(grant.epoch), ++sequence);
}

async function observingPage(t: TestContext, live: LiveRuntime) {
  const ws = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
  t.after(() => ws.terminate());
  let s = 0;
  const frames: BrowserFrame[] = [];
  ws.on('message', data => frames.push(JSON.parse(String(data))));
  await once(ws, 'open');
  return {
    frames,
    send: (record: BrowserRecord) => ws.send(JSON.stringify({ v: 1, s: ++s, ...record })),
    state: () => frames.findLast(f => f.t === 'conn.state'),
  };
}

async function crashSite(t: TestContext, holdReply = false) {
  await setup();
  const child = fork(new URL('./fixtures/live/crash-server.ts', import.meta.url), {
    execArgv: [], env: { ...process.env, CRASH_APP: url(app), CRASH_WRITER: url(writer),
      CRASH_HOLD_REPLY: holdReply ? 'yes' : 'no' },
  });
  const exit = once(child, 'exit');
  async function crash() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    assert.equal((await exit)[1], 'SIGKILL');
  }
  t.after(crash);
  const [info] = await once(child, 'message', { signal: AbortSignal.timeout(12_000) });
  const privateKey = createPrivateKey(info.privateKey);
  const keys = { privateKey, publicKey: createPublicKey(privateKey), sessionKey: info.sessionKey };
  const live = { ...info, config: info, privateKey, headers: () => info.headers,
    request: (path: string, init: RequestInit) => fetch(`http://127.0.0.1:${info.publicPort}${path}`,
      { ...init, headers: { ...info.headers, ...init.headers } }),
  } as LiveRuntime;
  await asMigration(c => seedWorkspace(c, { tenantId: info.tenantId, userId: info.ownerUserId, workspaceId: 'ws-live', name: 'Live' }));
  await eventually(async () => (await health(live, 'readyz/control')).status === 200, 'child not ready');
  const desk = await workstation(t, live, ['s1']);
  const page = await tab(t, live, 's1');
  page.credit();
  await desk.opening();
  const restart = async () => {
    await crash();
    const next = await timedSite(t, undefined, keys);
    assert.deepEqual((await next.status()).latches, (await next.status()).latches.filter((l: string) => l === 'killed'));
    assert.equal(await next.ready(), 503);
    return { ...next, live: { ...next.live, headers: live.headers } };
  };
  return { live, desk, page, crash, restart };
}

for (const at of ['rest', 'output', '60 s of silence'] as const) {
  test(`SIGKILL during ${at} resumes the same terminal without owner action`, { skip }, async t => {
    const { desk, page, crash, restart } = await crashSite(t);
    if (at !== 'rest') {
      desk.output('before');
      await page.received.next('term.out');
    }
    if (at === '60 s of silence') await silence(60, async () => {
      await desk.next('err', f => f.code === 'broker-generation-unconfirmed');
      assert.equal(page.received.all('term.out').length, 1);
      await crash();
    });
    if (at === 'output') desk.output('last');
    const next = await restart();
    assert.equal((await workstation(t, next.live, [], 'err')).first.code, 'broker-fence-pending');
    const waiting = await observingPage(t, next.live);
    await next.activate();
    const again = await workstation(t, next.live, null);
    await again.next('credit', f => f.ch === 1);
    assert.equal(waiting.frames.some(f => f.t === 'term.out'), false);
    again.list(['s1']);
    const resumed = await tab(t, next.live, 's1');
    resumed.credit();
    assert.equal((await again.opening()).mode, 'observe');
    again.output('after');
    await resumed.received.next('term.out');
    assert.equal(again.typed(), '');
  });
}

const orderId = 'c29tZXJhbmRvbW9yZGVyaQ';
const stopOrder = (live: LiveRuntime, id = orderId) =>
  live.request('/api/v1/kill', { method: 'POST', headers: { 'Idempotency-Key': id } });

for (const at of ['before commit', 'after commit before reply', 'after reply'] as const) {
  test(`SIGKILL ${at} preserves the stop without a false acknowledgement`, { skip }, async t => {
    const { live, desk, crash, restart } = await crashSite(t, at === 'after commit before reply');
    await asRole(app, async c => {
      if (at === 'before commit') await c.query('begin; select * from remote.v1_control_state for update');
      let answered = false;
      const reply = stopOrder(live).then(r => { answered = true; return r.status; }, () => 0);
      await desk.closed;
      assert.deepEqual(desk.all('kill'), []);
      if (at === 'before commit') {
        assert.equal((await c.query('select killed from remote.v1_control_state')).rows[0].killed, false);
      } else if (at === 'after reply') assert.equal(await reply, 200);
      else await eventually(async () => (await c.query('select killed from remote.v1_control_state')).rows[0].killed,
        'no commit before HTTP reply');
      assert.equal(answered, at === 'after reply');
      await crash();
      if (at === 'before commit') await c.query('rollback');
      assert.equal(await reply, at === 'after reply' ? 200 : 0);
    });
    const next = await restart();
    if (at === 'before commit') {
      assert.equal((await stopOrder(next.live)).status, 503);
    }
    for (let i = 0; i < 4; i++) await next.beat();
    assert.equal((await stopOrder(next.live)).status, 200);
    assert.equal(await next.ready(), 503);
    assert.equal((await workstation(t, next.live, [], 'err')).first.code, 'handshake_busy');
    assert.equal(next.live.controlState.snapshot().orderId, orderId);
    assert.deepEqual((await next.status()).latches, ['killed']);
  });
}

test('both brokers take stops during handover and only the fenced successor confirms them', { skip }, async t => {
  await setup();
  const keys = siteKeys();
  const previous = await timedSite(t, undefined, keys);
  await previous.activate();
  const next = await timedSite(t, undefined, keys);
  const secondId = 'YW5vdGhlcnJhbmRvbWlkMg';
  for (const [runtime, id] of [[next.live, orderId], [previous.live, secondId]] as const) {
    const reply = await stopOrder(runtime, id);
    assert.equal(reply.status, 503);
    assert.equal((await reply.json()).code, 'stop-pending');
  }
  const before = await asRole(app, async c => (await c.query('select * from remote.v1_control_state')).rows[0]);
  assert.equal(before.killed, true);
  assert.deepEqual(Object.keys(before.control_orders).sort(), [orderId, secondId].sort());
  previous.clock.advance(8_000);
  for (let i = 0; i < 4; i++) await next.beat();
  for (const id of [orderId, secondId]) assert.equal((await stopOrder(next.live, id)).status, 200);
  assert.equal(next.live.controlState.snapshot().stateGeneration, Number(before.state_generation));
});

async function legacyStop(live: LiveRuntime, id: string) {
  const response = await live.request('/api/v1/kill', { method: 'POST',
    body: JSON.stringify({ revokeKey: true, orderId: id }) });
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.deepEqual([answer.orderId, answer.fenced, answer.persisted, answer.enforced], [id, true, true, true]);
  assert.equal('workstationAcked' in answer, false);
  assert.deepEqual(live.controlState.receipt!(id)!.revoked, []);
  const row = await inspect(async c => (await c.query('select killed, revoked_node_fingerprints from remote.v1_control_state')).rows[0]);
  assert.deepEqual(row, { killed: true, revoked_node_fingerprints: [] });
  await live.audit.flush();
  const audit = await inspect(c => c.query(
    "select payload from audit.events where event='revoke-request-ignored' and payload->>'orderId'=$1", [id]));
  assert.deepEqual(audit.rows.map(r => r.payload), [{
    event: 'revoke-request-ignored', count: 1, orderId: id, opId: 'revoke:' + id, phase: 'outcome', outcome: 'refused',
  }]);
}

test('a successor keeps both the site pin and the keys detached by a first stop on another broker', { skip }, async t => {
  await setup();
  const paired = siteKeys();
  const pin = siteKeys();
  const seed = await timedSite(t, undefined, paired);
  await seed.live.stop();
  // Existing enrolment, different site pin. The successor never saw the link.
  const a = await timedSite(t, undefined, pin);
  await a.activate();
  const desk = await workstation(t, { ...a.live, privateKey: paired.privateKey }, []);
  const cut = stopOrder(a.live);
  await desk.closed;
  assert.deepEqual(desk.all('kill'), []);
  assert.equal((await cut).status, 200);
  const b = await timedSite(t, undefined, pin);
  for (let i = 0; i < 4; i++) await b.beat();
  assert.equal((await recoveryPage(t, b.live, 'reactivate')).state.orderId, orderId);
  const secondId = 'cmV2b2tlLXNlY29uZC1pZA';
  await legacyStop(b.live, secondId);
  await legacyStop(b.live, secondId);
  assert.deepEqual(b.live.controlState.snapshot().revokedNodeFingerprints, []);
});

test('a delayed claim retry cannot take over from the winner after losing the reply', { skip }, async t => {
  await setup();
  const pool = new pg.Pool({ connectionString: url(app) });
  const query = pool.query.bind(pool);
  let lost = false;
  t.mock.method(pool, 'query', async (sql: string, args: unknown[]) => {
    const result = await query(sql, args);
    if (sql === brokerClaimSql && !lost) {
      lost = true;
      await query("update remote.v1_control_state set broker_generation=broker_generation+1, boot_id='winner'");
      throw new Error('claim reply lost');
    }
    return result;
  });
  const { status, ready } = await timedSite(t, pool, undefined, '');
  await eventually(async () => {
    const current = await status();
    return current.superseded || current.brokerGeneration !== null;
  }, 'lost reply never resolved');
  assert.equal((await status()).superseded, true);
  assert.equal(await ready(), 503);
  assert.equal(await inspect(async c => (await c.query('select boot_id from remote.v1_control_state')).rows[0].boot_id), 'winner');
});

test('a silent database on first claim leaves the stop route up and retries with the original restrictions', { skip }, async t => {
  await setup();
  const keys = siteKeys();
  const owner = await liveRuntime(t, {}, undefined, {}, keys);
  await owner.stop();
  await asRole(app, async c => {
    await c.query('begin; update remote.v1_control_state set quarantined=true');
    const start = Date.now();
    const { live, status, ready } = await timedSite(t, undefined, keys, owner.headers().cookie);
    assert.ok(Date.now() - start < 1_500, 'listening waited for the first claim');
    assert.equal((await health(live, 'startupz')).status, 200);
    assert.equal((await status()).brokerGeneration, null);
    assert.equal(await ready(), 503);
    assert.equal((await stopOrder(live)).status, 503);
    await c.query('commit');
    await eventually(async () => (await status()).brokerGeneration !== null, 'no claim after silence');
    await eventually(async () => (await status()).latches.length === 2, 'missing emergency stop or original quarantine');
    assert.deepEqual((await status()).latches, ['killed', 'quarantined']);
    assert.equal((await workstation(t, live, [], 'err')).first.code, 'handshake_busy');
  });
});

for (const fault of ['silent', 'refusing for 30 seconds']) {
  test(`both ports serve the emergency stop and owner shell at boot with PostgreSQL ${fault}`, { skip }, async t => {
    await setup();
    const keys = siteKeys();
    const owner = await liveRuntime(t, {}, undefined, {}, keys);
    await owner.stop();
    const boot = async () => {
      const start = Date.now();
      const site = await timedSite(t, undefined, keys, owner.headers().cookie);
      const { live, ready } = site;
      assert.ok(Date.now() - start < 1_500, 'listening waited for PostgreSQL');
      for (const path of ['startupz', 'livez', 'readyz']) assert.equal((await health(live, path)).status, 200);
      assert.equal(await ready(), 503);
      const shell = await live.request('/');
      assert.equal(shell.status, 200);
      assert.match(await shell.text(), /\/assets\/app\.js/u);
      assert.equal((await live.request('/auth/session')).status, 200);
      assert.equal((await live.request('/', { headers: { cookie: '' } })).status, 302);
      assert.equal((await live.request('/auth/session', { headers: { cookie: '' } })).status, 401);
      for (const path of ['/auth/login', '/auth/step-up/blank', '/enrolment/approve', '/api/v1/reactivate']) {
        assert.equal((await live.request(path, path.startsWith('/api') ? { method: 'POST' } : {})).status, 503, path);
      }
      const browser = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
      t.after(() => browser.terminate());
      await assert.rejects(once(browser, 'open'), /503/u);
      const refused = await workstation(t, live, [], 'err');
      assert.equal(refused.first.retryable, true);
      assert.deepEqual(refused.all('ready'), []);
      const pending = await stopOrder(live);
      assert.equal(pending.status, 503);
      const body = await pending.json();
      assert.deepEqual([body.orderId, body.fenced, body.persisted, body.code], [orderId, true, false, 'stop-pending']);
      return site;
    };
    let site: Awaited<ReturnType<typeof boot>>;
    if (fault === 'silent') {
      await silence(0, async () => { site = await boot(); });
    } else {
      await admin(c => c.query(`alter role ${app} nologin`));
      try {
        const start = Date.now();
        site = await boot();
        while (Date.now() - start < 30_000) {
          assert.equal((await health(site.live, 'startupz')).status, 200);
          assert.equal(await site.ready(), 503);
          await sleep(1_000);
        }
      } finally { await admin(c => c.query(`alter role ${app} login`)); }
    }
    const { live, status, beat } = site!;
    await eventually(async () => (await status()).brokerGeneration !== null &&
      !!live.controlState.receipt!(orderId), 'the same listener must claim and persist the pending stop');
    for (let i = 0; i < 4; i++) await beat();
    assert.equal((await stopOrder(live)).status, 200);
    assert.equal((await workstation(t, live, [], 'err')).first.code, 'handshake_busy');
  });
}

test('a committed emergency stop has a correlated audit intent and outcome', { skip }, async t => {
  await setup();
  const { live, activate } = await timedSite(t);
  await activate();
  assert.equal((await stopOrder(live)).status, 200);
  await eventually(async () => inspect(async c => (await c.query(
    "select * from audit.events where event='site-kill-all' and op_id=$1 and phase='outcome' and payload->>'outcome'='applied'",
    [orderId])).rowCount === 1), 'no correlated outcome');
  await inspect(async c => {
    const { rows } = await c.query("select phase,boot_id from audit.events where op_id=$1 order by phase", [orderId]);
    assert.deepEqual(rows.map(r => r.phase), ['intent', 'outcome']);
    assert.ok(rows.every(r => r.boot_id === live.controlState.snapshot().bootId));
  });
});

test('lost commit replies reconcile the stop and owner release by id without replaying either', { skip }, async t => {
  await setup();
  const { live, activate } = await timedSite(t);
  await activate();
  const pool = new pg.Pool({ connectionString: url(app) });
  t.after(() => pool.end());
  const query = pool.query.bind(pool);
  const store = new PgControlStateStore({ pool: { query: (async (sql: string, args: unknown[]) => {
    const result = await query(sql, args);
    if (sql === controlStateRestrictSql || sql === controlStatePermitSql('killed')) throw new Error('lost reply');
    return result;
  }) as typeof pool.query } });
  t.after(() => store.close());
  await store.load();
  const before = live.controlState.snapshot();
  const caller = { bootId: before.bootId!, brokerGeneration: before.brokerGeneration };
  const stop = await store.restrict('killed', { orderId });
  assert.equal(stop.persisted, true);
  assert.equal(stop.stateGeneration, before.stateGeneration + 1);
  assert.deepEqual(await store.permit('reactivate', stop.stateGeneration, 'other', caller),
    { ok: true, stateGeneration: stop.stateGeneration + 1 });
  await live.controlState.restrict('killed', { orderId });
  assert.equal(live.controlState.snapshot().killed, false);
  assert.equal(live.controlState.snapshot().stateGeneration, stop.stateGeneration + 1);
  assert.equal(store.snapshot().killed, false);
});

test('a repeated order after owner release cannot stop a workstation again', { skip }, async t => {
  await setup();
  const { live, activate, beat } = await timedSite(t);
  await activate();
  const send = (header: string, body: string) => live.request('/api/v1/kill', {
    method: 'POST', headers: { 'Idempotency-Key': header }, body: JSON.stringify({ orderId: body }),
  });
  const stop = await send(orderId, 'different-valid-order');
  assert.equal(stop.status, 200);
  assert.equal((await stop.json()).orderId, orderId);
  await recover(t, live, 'reactivate', beat);
  await beat();
  const desk = await workstation(t, live, []);
  const before = live.controlState.snapshot().stateGeneration;
  for (const retry of [await stopOrder(live), await send('', orderId), await send('invalid!', orderId)]) {
    const body = await retry.json();
    assert.deepEqual([retry.status, body.orderId, body.code], [409, orderId, 'order-lifted']);
  }
  assert.equal(live.controlState.snapshot().stateGeneration, before);
  await beat();
  await desk.next('authority.renew');
  assert.deepEqual(desk.all('kill'), []);
});

test('signed workstation metadata cannot issue a site stop or ban a key', { skip }, async t => {
  await setup();
  const { live, activate, ready } = await timedSite(t);
  await activate();
  await workstation(t, live, [], 'state.active', undefined, undefined, undefined, 0, { killId: orderId, revokeKey: true });
  assert.equal(await ready(), 200);
  assert.equal(live.controlState.receipt!(orderId), undefined);
  assert.deepEqual(live.controlState.snapshot().revokedNodeFingerprints, []);
});

test('site stop is silent until close and the same share returns on retry after passkey release', { skip }, async t => {
  const { live, desk, beat, ready } = await controlledSite(t);
  const before = desk.records();
  const request = stopOrder(live);
  await eventually(async () => live.controlState.snapshot().killed, 'no immediate stop');
  assert.deepEqual(desk.records(), before, 'no application frame may reach a linked workstation');
  const reply = await request;
  await desk.closed;
  assert.deepEqual(desk.records(), before);
  assert.equal(reply.status, 200);
  const expected = { orderId, ok: true, fenced: true, persisted: true, enforced: true,
    stateGeneration: String(live.controlState.snapshot().stateGeneration) };
  assert.deepEqual(await reply.json(), expected);
  // The new page repeats the same order in both the header and the JSON body.
  const replay = await live.request('/api/v1/kill', {
    method: 'POST', headers: { 'Idempotency-Key': orderId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, revokeKey: false }),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), expected);
  assert.equal(await ready(), 503);
  assert.deepEqual(live.controlState.snapshot().revokedNodeFingerprints, []);
  for (let i = 0; i < 2; i++) {
    const retry = await workstation(t, live, ['s1'], 'err');
    await retry.closed;
    assert.deepEqual(retry.records(), [
      { v: 1, s: 1, t: 'err', ch: 0, code: 'handshake_busy', retryable: true, retryAfterMs: 5000 },
    ]);
    await beat();
  }
  assert.notEqual((await live.request('/api/v1/reactivate', { method: 'POST', body: '{}' })).status, 200);
  assert.equal(await ready(), 503);
  const state = await recover(t, live, 'reactivate', beat);
  assert.equal(state.orderId, orderId);
  await beat();
  const again = await workstation(t, live, ['s1']);
  const page = await tab(t, live, 's1');
  page.credit();
  assert.equal((await again.opening()).mode, 'observe');
  again.output('same terminal');
  await page.received.next('term.out');
  assert.equal(again.typed(), '');
});

test('a passkey only renews a detached key for one fixed window within the original pairing', { skip }, async t => {
  await setup();
  const { live, clock, activate, beat } = await timedSite(t);
  await activate();
  const { nodeId, enrollmentRef } = live.config;
  let at = clock.now();
  const reader = createEnrollmentStore(live.config, url(app), { isReady: () => true, append: async () => {} },
    () => at, () => {});
  t.after(() => reader.close());
  const lookup = () => reader.lookup(nodeId, enrollmentRef);
  const linkUntil = (time: number) => asRole(app, db =>
    db.query('update remote.cme_enrolments set link_auth_expires_at=$1', [new Date(time).toISOString()]));
  await linkUntil(at + 1_000);
  assert.equal((await stopOrder(live)).status, 200);
  await recover(t, live, 'reactivate', beat);
  at = clock.now();
  assert.equal(await lookup(), undefined, 'an idle expired key was never linked');
  await linkUntil(at + 1_000);
  const desk = await workstation(t, live, []);
  assert.equal((await stopOrder(live, 'a-second-site-stop')).status, 200);
  await desk.closed;
  await beat();
  at = clock.now();
  assert.equal(await lookup(), undefined, 'no early admission while stopped');
  await recover(t, live, 'reactivate', beat);
  const end = clock.now() + 86_400_000;
  at = end - 1;
  assert.equal((await lookup())?.expiresAt, end);
  at = end;
  assert.equal(await lookup(), undefined, 'a reconnect cannot stretch the window');
  at = clock.now();
  await asRole(app, db => db.query('update remote.cme_enrolments set refresh_expires_at=$1',
    [new Date(at + 1_000).toISOString()]));
  assert.equal((await lookup())?.expiresAt, at + 1_000);
  at += 1_000;
  assert.equal(await lookup(), undefined, 'the passkey cannot extend the refresh deadline');
});

/** Asks the live trunk the link question, signed with the pinned key; answers its `link.state` or refusal code. */
async function askLink(t: TestContext, live: LiveRuntime): Promise<string> {
  const socket = new WebSocket(`ws://127.0.0.1:${live.publicPort}/trunk/v1`);
  t.after(() => socket.terminate());
  const decoder = new FrameDecoder();
  return new Promise<string>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('close', () => resolve('closed'));
    socket.on('message', (data) => {
      for (const frame of decoder.push(new Uint8Array(data as Buffer))) {
        if (frame.t === 'hello') {
          const { nonce, meshId, endpoint, tenantId, serverTime } = frame;
          const asked = { nodeId: live.config.nodeId, enrolmentRef: live.config.enrollmentRef, protocolVersions: [1, 2], clientTime: Date.now() };
          const signature = sign(null, canonicalBytes({ t: 'link.query', nonce, meshId, endpoint, tenantId, serverTime, ...asked }), live.privateKey);
          socket.send(encodeRecord({ v: 1, t: 'link.query', ch: 0, s: 1, ...asked, signature: signature.toString('base64') }, 32_768));
        } else if (frame.t === 'link.state') {
          resolve(String(frame.state));
          socket.close();
        } else if (frame.t === 'err') resolve(String(frame.code));
      }
    });
  });
}

test('the link question is clear only for the running generation that fenced its predecessor', { skip }, async t => {
  await setup();
  // A predecessor server still names generation 4 when this one starts.
  await inspect(c => c.query("update remote.v1_control_state set broker_generation = 4, fenced_through_generation = 2, " +
    "boot_id = 'old-server', run_state = 'running'"));
  const { live, beat, activate } = await timedSite(t);
  const store = live.controlState;
  const row = async () => inspect(async c => (await c.query('select broker_generation, boot_id, fenced_through_generation from remote.v1_control_state')).rows[0]);
  await beat();
  const claimed = await row();
  assert.equal(String(claimed.broker_generation), '5');
  const owner = { brokerGeneration: 5, bootId: String(claimed.boot_id) };
  const fingerprint = computeKeyFingerprint(createPublicKey(live.privateKey));
  assert.ok(store.holdsLinkAuthority, 'the PostgreSQL store offers the proof');
  assert.equal(await store.holdsLinkAuthority(owner, fingerprint), false, 'the predecessor is not fenced yet');
  await activate();
  assert.equal(String((await row()).fenced_through_generation), '4');
  assert.equal(await store.holdsLinkAuthority(owner, fingerprint), true);
  assert.equal(await askLink(t, live), 'clear');
  assert.equal(await store.holdsLinkAuthority({ ...owner, bootId: 'old-server' }, fingerprint), false, 'another boot');
  assert.equal(await store.holdsLinkAuthority({ ...owner, brokerGeneration: 4 }, fingerprint), false, 'an older generation');
  for (const [doubt, sql] of [
    ['a revoked key', "update remote.v1_control_state set revoked_node_fingerprints = array[$1]"],
    ['a quarantine', 'update remote.v1_control_state set quarantined = true where $1::text is not null'],
    ['a stop', 'update remote.v1_control_state set killed = true where $1::text is not null'],
  ] as const) {
    await inspect(c => c.query(sql, [fingerprint]));
    assert.equal(await store.holdsLinkAuthority(owner, fingerprint), false, doubt);
    await inspect(c => c.query("update remote.v1_control_state set revoked_node_fingerprints = '{}', quarantined = false, killed = false"));
    assert.equal(await store.holdsLinkAuthority(owner, fingerprint), true, doubt + ' undone');
  }
  assert.equal(await store.holdsLinkAuthority(owner, 'AAAA-BBBB-CCCC-DDDD'), true, 'only its own key');
  const failing = new PgControlStateStore({ pool: { query: async () => { throw new Error('statement timeout'); }, on() {} } as never });
  assert.equal(await failing.holdsLinkAuthority(owner, fingerprint), false, 'a failed read proves nothing');
  // Another server claims the generation. This one has not heard of it yet: never clear.
  await inspect(c => c.query("update remote.v1_control_state set broker_generation = 6, boot_id = 'new-server'"));
  assert.equal(await store.holdsLinkAuthority(owner, fingerprint), false);
  assert.equal(await askLink(t, live), 'occupied');
});

for (const meshVersion of ['0.48.3', '0.48.5']) {
  test(`published workstation ${meshVersion} resumes the same share after a site stop outlasts link authorization`, { skip }, async t => {
    await setup();
    const identity = await createIdentity(meshVersion);
    assert.equal(identity.version, meshVersion);
    const keys = { ...siteKeys(), publicKey: createPublicKey(identity.publicKeyPem) };
    const live = await liveRuntime(t, { REMOTE_PINNED_NODE_ID: identity.nodeId }, { app: url(app), writer: url(writer) }, {
      clock: systemClock, qualifiedClock: undefined, brokerGeneration: undefined, controlStateStore: undefined,
    }, keys);
    await eventually(async () => (await health(live, 'readyz/control')).status === 200, 'no real lease');
    // Shorten only the link window. Keep the original pairing and the worker's real clock.
    const deadline = Date.now() + 8_000;
    await asRole(app, async db => {
      const changed = await db.query('update remote.cme_enrolments set link_auth_expires_at=$1 where enrolment_ref=$2',
        [new Date(deadline).toISOString(), live.config.enrollmentRef]);
      assert.equal(changed.rowCount, 1);
    });
    const machine = await Workstation.start({
      origin: live.config.base.publicOrigin, meshId: live.config.base.meshId, tenantId: live.config.tenantId,
    }, { terminal: 'available', clockErrorMs: 100, meshVersion, socketUrl: `ws://127.0.0.1:${live.publicPort}/trunk/v1` });
    t.after(() => machine.stop());
    const { tap } = machine;
    async function observe() {
      await eventually(async () => machine.status().state === 'ready', 'no active trunk');
      const page = await observingPage(t, live);
      page.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      await eventually(async () => page.frames.some(f => f.t === 'cat.snapshot.part'), 'no catalogue');
      const sid = page.frames.findLast(f => f.t === 'cat.snapshot.part')!.rows[0].sid;
      page.send({ t: 'term.open', ch: 2, sid, nodeId: identity.nodeId, mode: 'observe',
        afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
      await eventually(async () => page.frames.some(f => f.t === 'term.opened'), 'no terminal');
      const opened = page.frames.findLast(f => f.t === 'term.opened')!;
      return [sid, opened.generation, opened.incarnation];
    }
    const terminal = await observe();
    assert.ok(Date.parse(String(tap.last('broker', 'ready')!.hardExpiresAt)) > deadline);
    assert.ok(Date.now() < deadline);
    let killed = machine.killed();
    const sample = setInterval(() => { killed ||= machine.killed(); }, 50);
    t.after(() => clearInterval(sample));
    const start = tap.events.length;
    const reply = await live.request('/api/v1/kill', { method: 'POST', body: JSON.stringify({ orderId, revokeKey: false }) });
    assert.equal(reply.status, 200);
    assert.equal('workstationAcked' in await reply.json(), false);
    await eventually(async () => Date.now() > deadline && machine.status().state === 'handshake-busy', 'no retry across expiry');
    const refusals = tap.events.slice(start).filter(e => e.from === 'broker');
    assert.ok(refusals.length > 0);
    for (const { record } of refusals) {
      assert.deepEqual([record.t, record.code, record.retryable, record.retryAfterMs], ['err', 'handshake_busy', true, 5000]);
    }
    await recover(t, live, 'reactivate');
    assert.deepEqual(await observe(), terminal);
    clearInterval(sample);
    assert.equal(killed || machine.killed(), false);
    assert.equal(tap.count('broker', 'kill'), 0);
    assert.equal(tap.count('broker', 'ready'), 2);
    await legacyStop(live, 'cmV2b2tlLXNlY29uZC1pZA');
    await eventually(async () => machine.status().state === 'handshake-busy', 'no retry after legacy stop');
    assert.equal(machine.killed(), false);
    assert.equal(tap.count('broker', 'kill'), 0);
    assert.equal(tap.count('h2a', 'bye'), 0);
  });
}

async function until(ms: number, check: () => boolean | Promise<boolean>, message: string) {
  for (const deadline = Date.now() + ms; !await check(); await sleep(100)) assert.ok(Date.now() < deadline, message);
}

// The published workstations against the shipped site and its real database: the
// production one (0.48.5, no link question) and the first that asks (0.51.0).
for (const [meshVersion, linkQuery] of [['0.48.5', 'on'], ['0.51.0', 'on'], ['0.51.0', 'off']] as const) {
  test(`published workstation ${meshVersion} takes control, is cut and comes back (link question ${linkQuery})`, { skip }, async t => {
    await setup();
    const identity = await createIdentity(meshVersion);
    assert.equal(identity.version, meshVersion);
    const keys = { ...siteKeys(), publicKey: createPublicKey(identity.publicKeyPem) };
    const live = await liveRuntime(t, { REMOTE_PINNED_NODE_ID: identity.nodeId, ...(linkQuery === 'off' ? { REMOTE_TRUNK_LINK_QUERY: 'off' } : {}) },
      { app: url(app), writer: url(writer) },
      { clock: systemClock, qualifiedClock: undefined, brokerGeneration: undefined, controlStateStore: undefined }, keys);
    const { tenantId, ownerUserId: userId } = live.config;
    await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
    await eventually(async () => (await health(live, 'readyz/control')).status === 200, 'no real lease');
    const machine = await Workstation.start({
      origin: live.config.base.publicOrigin, meshId: live.config.base.meshId, tenantId: live.config.tenantId,
    }, { terminal: 'available', clockErrorMs: 100, meshVersion, socketUrl: `ws://127.0.0.1:${live.publicPort}/trunk/v1` });
    t.after(() => machine.stop());
    const { tap, terminal } = machine;
    const asks = meshVersion === '0.51.0' && linkQuery === 'on';
    let held = false;
    async function control(text: string): Promise<{ page: { frames: BrowserFrame[] }; type: (typed: string) => Promise<void> }> {
      await until(15_000, () => machine.status().state === 'ready', 'no active trunk');
      const page = await observingPage(t, live);
      page.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      await eventually(async () => page.frames.some(f => f.t === 'cat.snapshot.part' && f.rows.length > 0), 'no catalogue');
      const sid = page.frames.findLast(f => f.t === 'cat.snapshot.part')!.rows[0].sid;
      page.send({ t: 'term.open', ch: 2, sid, nodeId: identity.nodeId, mode: 'observe',
        afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
      await eventually(async () => page.frames.some(f => f.t === 'term.opened'), 'no terminal');
      const { generation, incarnation } = page.frames.findLast(f => f.t === 'term.opened')!;
      page.send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      const states = () => page.frames.filter(f => f.t === 'term.ctl.state' && f.ch === 2);
      const ask = async (fields: Record<string, unknown>) => {
        const before = states().length;
        page.send({ t: 'term.ctl', ch: 2, sid, generation, incarnation, action: 'acquire', ...fields } as never);
        await eventually(async () => states().length > before, 'no control answer');
        return states().at(-1)!;
      };
      const challenge = await ask({});
      if (held) {
        // Another page still holds the terminal: it kept its control across the cut.
        assert.equal(challenge.state, 'refused-held');
        return { page, type: async () => {} };
      }
      assert.equal(challenge.state, 'refused-step-up-required');
      const start = await live.request('/auth/step-up/start', { method: 'POST', body: new URLSearchParams({ startTicket: String(challenge.startTicket) }) });
      assert.equal(start.status, 303);
      assert.equal((await live.request(live.provider.approve(start.headers.get('location')!, Date.now()))).status, 303);
      const grant = await ask({ acquireChallengeId: challenge.acquireChallengeId });
      assert.equal(grant.state, 'granted', JSON.stringify(grant));
      let inSeq = 0;
      const type = async (typed: string) => {
        const written = terminal.writes.length;
        const sent = ++inSeq;
        page.send({ t: 'term.in', ch: 2, sid, generation, incarnation, epoch: grant.epoch, inSeq: sent, ackThrough: sent - 1,
          origin: 'user', dataB64: Buffer.from(typed).toString('base64') } as never);
        const from = page.frames.length;
        await until(12_000, () => page.frames.some(f => f.t === 'term.in.ack' && f.ch === 2 && f.inSeq === sent && f.result === 'applied'),
          'input not applied: ' + JSON.stringify(page.frames.slice(from - 12).filter(f => f.ch === 2 || f.t === 'conn.state' || f.t === 'err')));
        assert.deepEqual(terminal.writes.slice(written), [typed]);
      };
      await type(text);
      return { page, type };
    }
    await until(15_000, () => machine.status().state === 'ready', 'no first trunk');
    const hello = tap.last('broker', 'hello')!;
    assert.equal(hello.linkQuery, linkQuery === 'on' ? 1 : undefined);
    const first = await control('before the cut');
    assert.deepEqual(tap.onLink(0, 'h2a').slice(0, 1).map(r => r.t), [asks ? 'link.query' : 'auth']);
    const cut = Date.now();
    const before = first.page.frames.length;
    tap.cut();
    await until(60_000, () => tap.count('broker', 'ready') === 2 && machine.status().state === 'ready', 'the workstation never came back');
    const back = Date.now() - cut;
    const links = tap.count('broker', 'hello');
    const last = tap.onLink(links - 1, 'h2a').map(r => r.t);
    assert.equal(last[0], asks ? 'link.query' : 'auth');
    if (asks) assert.equal(tap.onLink(links - 1, 'broker').find(r => r.t === 'link.state')?.state, 'clear');
    assert.equal(tap.events.some(e => e.from === 'h2a' && e.record.t === 'link.query'), asks);
    // Back within the workstation's 30 s control grace, the page that held control
    // keeps it with no new passkey, and another page is told the terminal is held.
    // Back after it (the legacy 47 s), control was let go and is taken again.
    held = back < 25_000;
    if (asks) assert.ok(held, `back after ${back} ms`);
    else assert.ok(back > 25_000, `the legacy path waits: back after ${back} ms`);
    if (held) {
      // The site reopens the page's terminal on the new link and resumes its lease first.
      await until(12_000, () => first.page.frames.slice(before).some(f => f.t === 'term.in.synced' && f.ch === 2), 'no lease resume');
      await first.type('kept across the cut');
    }
    await control('after the cut');
    const controlled = Date.now() - cut;
    const snapshot = live.controlState.snapshot();
    assert.deepEqual([snapshot.killed, snapshot.quarantined, snapshot.revokedNodeFingerprints], [false, false, []]);
    assert.equal(machine.killed(), false);
    t.diagnostic(`back after ${back} ms on dial ${links}, control ${held ? 'kept' : 'taken again'} after ${controlled} ms`);
  });
}

test('a legacy revoke request cuts the site without a workstation kill or key ban', { skip }, async t => {
  const { live, desk, beat } = await controlledSite(t);
  await legacyStop(live, orderId);
  await desk.closed;
  assert.deepEqual(desk.all('kill'), []);
  await beat();
  const refused = await workstation(t, live, [], 'err');
  assert.deepEqual([refused.first.code, refused.first.retryable], ['handshake_busy', true]);
  assert.deepEqual(refused.all('ready'), []);
  await recover(t, live, 'reactivate', beat);
  await beat();
  await workstation(t, live, ['s1']);
});

for (const miss of [false, true]) {
  test(`a lost claim reply arrives after retry with the same boot${miss ? ' and a temporary missing row' : ''}`, { skip }, async t => {
    await setup();
    const pool = new pg.Pool({ connectionString: url(app) });
    const query = pool.query.bind(pool);
    const attempts: unknown[] = [];
    let deliver!: () => void;
    let delivered = false;
    t.mock.method(pool, 'query', async (sql: string, args: unknown[]) => {
      if (sql !== brokerClaimSql) return query(sql, args);
      attempts.push(args[0]);
      if (miss && attempts.length === 2) {
        // A retry sees no singleton. By its follow-up SELECT the row is
        // visible again with the higher generation committed by this boot.
        return inspect(async client => {
          await client.query('begin; delete from remote.v1_control_state');
          const empty = await client.query(sql, args);
          await client.query('rollback');
          return empty;
        });
      }
      const result = await query(sql, args);
      if (attempts.length === 1) {
        const late = new Promise<void>(resolve => { deliver = resolve; }).then(() => {
          delivered = true;
          return result;
        });
        return Promise.race([late, Promise.reject(new Error('claim timeout'))]);
      }
      return result;
    });
    const { activate, status, live } = await timedSite(t, pool, undefined, '');
    await eventually(async () => {
      const current = await status();
      return current.superseded || current.brokerGeneration !== null;
    }, 'no retry after a lost reply');
    assert.equal(delivered, false);
    deliver();
    const current = await status();
    assert.equal(delivered, true);
    assert.equal(current.superseded, false);
    assert.equal(current.brokerGeneration, '1');
    assert.deepEqual(attempts, Array(miss ? 3 : 2).fill(live.controlState.snapshot().bootId));
    await activate();
  });
}

test('a missing singleton survives migration replay and the waiting site retries its claim', { skip }, async t => {
  await setup();
  await inspect(c => c.query('delete from remote.v1_control_state'));
  await asMigration(c => c.query(boundStepUp));
  assert.equal(await inspect(async c => (await c.query('select * from remote.v1_control_state')).rowCount), 0);
  const { live, ready, status } = await timedSite(t, undefined, undefined, '');
  assert.equal(await ready(), 503);
  assert.equal((await status()).pg, false);
  assert.equal((await health(live, 'startupz')).status, 200);
  await inspect(c => c.query('insert into remote.v1_control_state (killed) values (true)'));
  await eventually(async () => (await status()).brokerGeneration !== null, 'claim was not retried');
  assert.deepEqual((await status()).latches, ['killed']);
  assert.equal((await workstation(t, live, [], 'err')).first.code, 'handshake_busy');
});

test('the first audit write must commit before a link, then admission resumes by itself', { skip }, async t => {
  await setup();
  await inspect(async c => {
    await c.query('begin; lock table audit.events in access exclusive mode');
    const { live, beat, ready, status } = await timedSite(t);
    for (let i = 0; i < 4; i++) await beat();
    assert.equal(await ready(), 503);
    assert.equal((await status()).audit, false);
    assert.equal((await workstation(t, live, [], 'err')).first.code, 'broker-generation-unconfirmed');
    await c.query('commit');
    await eventually(async () => await ready() === 200, 'no automatic audit recovery');
    assert.ok((await c.query("select 1 from audit.events where event = 'audit-probe'")).rowCount);
    await workstation(t, live, []);
  });
});

test('an unwritable audit journal at boot holds admission but leaves emergency stop reachable', { skip }, async t => {
  await setup();
  await inspect(c => c.query(`revoke insert on audit.events from ${writer}`));
  const { live, ready, beat } = await timedSite(t);
  for (let i = 0; i < 4; i++) await beat();
  assert.equal((await health(live, 'startupz')).status, 200);
  assert.equal(await ready(), 503);
  assert.equal((await workstation(t, live, [], 'err')).first.code, 'broker-generation-unconfirmed');
  assert.equal((await stopOrder(live)).status, 200);
  await inspect(c => c.query(`grant insert on audit.events to ${writer}`));
  await eventually(async () => inspect(async c => !!(await c.query(
    "select 1 from audit.events where event = 'audit-probe'")).rowCount), 'no committed write probe');
  assert.equal(await ready(), 503);
  await recover(t, live, 'reactivate', beat);
});

for (const latch of ['none', 'killed', 'quarantined'] as const) {
  test(`claim ignores a legacy recovery flag with ${latch} and keeps revocations`, { skip }, async t => {
    await setup();
    await asRole(app, client => client.query(`update remote.v1_control_state
      set recovery_required = true, killed = $1, quarantined = $2,
          revoked_node_fingerprints = array['revoked'], run_state = 'running'`,
    [latch === 'killed', latch === 'quarantined']));
    const { live, status } = await timedSite(t);
    const row = await asRole(app, async client => (await client.query('select * from remote.v1_control_state')).rows[0]);
    assert.equal(row.recovery_required, latch !== 'none');
    assert.deepEqual((await status()).latches, latch === 'none' ? [] : [latch]);
    assert.equal(live.controlState.isKeyRevoked('revoked'), true);
    assert.equal(live.controlState.snapshot().lastStop, undefined);
    assert.equal((await workstation(t, live, [], 'err')).first.code, latch === 'killed' ? 'handshake_busy'
      : latch === 'quarantined' ? 'node-quarantined' : 'broker-fence-pending');
  });
}

test('a committed stop reaches every waiting page before another heartbeat', { skip }, async t => {
  await setup();
  const { live, activate } = await timedSite(t);
  await activate();
  const pages = await asRole(app, async actor => {
    await actor.query('begin');
    await actor.query('select * from remote.v1_control_state for update');
    const reply = await stopOrder(live);
    assert.equal(reply.status, 503);
    assert.equal((await reply.clone().json()).code, 'stop-pending');
    assert.equal((await reply.json()).persisted, false);
    const connected = [await observingPage(t, live), await observingPage(t, live)];
    await eventually(async () => connected.every(p => p.state()?.persisted === false), 'missing pending stop');
    for (const page of connected) {
      assert.equal(page.state()?.orderId, orderId);
      assert.deepEqual(page.state()?.latches, []);
      assert.equal(page.state()?.lastStop, undefined);
      assert.equal(page.state()?.mode, 'restricted');
    }
    await actor.query('commit');
    return connected;
  });
  await eventually(async () => !live.controlState.pendingRestrictive(), 'stop did not commit');
  const row = await asRole(app, async actor => (await actor.query(
    'select killed, state_generation, last_stop from remote.v1_control_state')).rows[0]);
  assert.equal(row.killed, true);
  // A refusal on the same socket bounds delivery without a heartbeat or a refresh.
  for (const page of pages) {
    page.send({ t: 'term.open', ch: 2, sid: 's1', nodeId: live.config.nodeId, mode: 'observe',
      afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    await eventually(async () => page.frames.some(f => f.t === 'err'), 'no refusal');
    const confirmed = page.state()!;
    assert.equal(confirmed.orderId, orderId);
    assert.deepEqual([confirmed.persisted, confirmed.control, confirmed.stateGeneration, confirmed.lastStop],
      [true, 'killed', String(row.state_generation), row.last_stop]);
  }
});

async function recoveryPage(t: TestContext, live: LiveRuntime, op: 'reactivate') {
  const socket = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
  t.after(() => socket.terminate());
  const receive = async () => JSON.parse(String((await once(socket, 'message', { signal: AbortSignal.timeout(5_000) }))[0]));
  const state = await receive();
  assert.equal(state.mode, 'restricted');
  assert.deepEqual(state.latches, ['killed']);
  assert.equal(state.recoveryAvailable, true);
  return {
    socket,
    state,
    async start() {
      socket.send(JSON.stringify({ v: 1, s: 1, t: 'ctl.recover', ch: 0, op }));
      const challenge = await receive();
      assert.equal(challenge.state, 'step-up-required');
      return challenge;
    },
  };
}

async function recover(t: TestContext, live: LiveRuntime, op: 'reactivate', beat?: () => Promise<void>) {
  const page = await recoveryPage(t, live, op);
  const challenge = await page.start();
  const start = await live.request('/auth/step-up/start', {
    method: 'POST', body: new URLSearchParams({ startTicket: challenge.startTicket }),
  });
  assert.equal(start.status, 303);
  await (beat ? beat() : sleep(2_200)); // An unchanged heartbeat must preserve the challenge.
  assert.equal((await live.request(live.provider.approve(start.headers.get('location')!, beat ? live.clock.now() : Date.now()))).status, 303);
  // The broker can publish the release before the HTTP response arrives.
  const frames: BrowserFrame[] = [];
  page.socket.on('message', data => frames.push(JSON.parse(String(data))));
  const response = await live.request('/api/v1/reactivate', {
    method: 'POST', body: JSON.stringify({ recoveryChallengeId: challenge.recoveryChallengeId }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).latches, []);
  await eventually(async () => frames.some(f => f.t === 'conn.state' && f.mode === 'full' &&
    f.latches.length === 0 && f.brokerFencePending === false), 'no serving conn.state on the recovery socket');
  assert.equal((await health(live, 'readyz/control')).status, 200);
  return page.state;
}

test('at 5900 ms the lease cuts keys, output, approvals, answers and stop until confirmation', { skip }, async t => {
  const views = t.mock.method(RemoteBroker.prototype, 'resolveChatView');
  const { live, clock, desk, phone, epoch, ready } = await controlledSite(t);
  const headers = { 'X-Remote-View': String(phone.opened.chatViewRef), 'X-Remote-Epoch': String(epoch),
    'X-Remote-Revision': '1', 'Content-Type': 'application/json' };
  const chat = '/api/v1/chat/sessions/s1/';
  assert.equal((await live.request(chat + 'bootstrap', { headers })).status, 200);
  // v1 issues no HTTP approval handles. Also exercise the actual mutation
  // gate with the authenticated session and view captured at bootstrap.
  const { this: broker, arguments: [session], result: view } = views.mock.calls[0];
  assert.ok(view);
  const submit = (payload: ChatMutation['payload']) => (broker as RemoteBroker).mutateChat(session, view, {
    epoch, payload, byteCount: 180, current: () => true,
    dispatch: () => () => assert.fail('lost command'),
  });
  const commands = [
    { t: 'sx.permission', requestId: 'request', decision: 'allow', argsDigest: 'a'.repeat(64) },
    { t: 'sx.input', inputId: epoch + ':abcdefghijklmnop', text: 'yes' },
  ] as const;
  for (const command of commands) {
    assert.equal(await submit(command), 202);
    await desk.next(command.t);
  }
  phone.stop();
  await desk.next('term.stop');
  await blockHeartbeat(clock, async () => {
    // Deliver the first timeout late. The retry is now outstanding across
    // the deadline, before the watchdog has had a chance to close the link.
    clock.advance(3_899);
    assert.equal(await ready(), 200);
    phone.type(epoch, 1);
    await desk.next('term.in');
    desk.output('before');
    await phone.received.next('term.out');
    clock.advance(1);
    assert.equal(await ready(), 503);
    for (const command of commands) assert.equal(await submit(command), 409);
    for (const [path, body] of [
      ['/api/v1/chat/messages/turn/approvals/choice', { decision: 'allow-once', argsDigest: 'a'.repeat(64) }],
      [chat + 'messages', { content: 'yes' }],
    ] as const) {
      const response = await live.request(path, { method: 'POST', body: JSON.stringify(body),
        headers: { ...headers, 'Idempotency-Key': epoch + ':abcdefghijklmnop' } });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { reason: 'view' });
    }
    desk.output('secret');
    await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
    phone.type(epoch, 2);
    phone.stop();
    for (let i = 0; i < 2; i++) {
      const denied = await phone.received.next('err');
      assert.deepEqual([denied.code, denied.retryable, denied.resuming], ['broker-generation-unconfirmed', true, true]);
    }
    assert.deepEqual(phone.received.all('term.exit'), []);
    clock.advance(1_100);
    assert.equal((await desk.next('err')).code, 'broker-generation-unconfirmed');
    phone.type(epoch, 3);
    assert.equal((await phone.received.next('err')).code, 'broker-generation-unconfirmed');
    assert.equal(await ready(), 503);
  });
  await eventually(async () => await ready() === 200, 'the same boot should resume');
  assert.equal(desk.typed(), 'a');
  for (const type of ['term.stop', 'sx.permission', 'sx.input']) assert.equal(desk.all(type).length, 1, type);
  assert.equal(phone.received.all('term.out').length, 1);
});

for (const outcome of ['live link', 'redial', 'withdrawal', 'owner stop', 'cursor marker', 'gap flag'] as const) {
  test(`output during two failed heartbeats: ${outcome}`, { skip }, async t => {
    const { live, clock, phone, desk, ready, beat, epoch } = await controlledSite(t);
    const lines = ['before\n', 'during one\n', 'during two\n', 'after\n'];
    const output = () => phone.received.all('term.out').map(frame =>
      [frame.ch, frame.firstSeq, Buffer.from(String(frame.dataB64), 'base64').toString()]);
    desk.output(lines[0]);
    await phone.received.next('term.out');
    const prefix = [[2, 1, lines[0]]];
    if (outcome === 'cursor marker' || outcome === 'gap flag') desk.onResume(outcome);
    let stop: Promise<Response> | undefined;
    await blockHeartbeat(clock, async (actor, first) => {
      clock.advance(1_500);
      await blockedBackend(actor, first);
      clock.advance(1_500);
      assert.equal(await ready(), 503);
      const credit = desk.all('credit').filter(frame => frame.ch === 2);
      const states = phone.received.all('conn.state').length;
      desk.output(lines[1]);
      desk.output(lines[2]);
      await eventually(async () => phone.received.all('conn.state').length > states ||
        phone.received.all('term.exit').length > 0, 'no waiting state');
      assert.deepEqual(phone.received.all('term.exit'), []);
      const waiting = await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
      assert.equal(waiting.mode, 'restricted');
      assert.deepEqual(output(), prefix);
      assert.deepEqual(desk.all('credit').filter(frame => frame.ch === 2), credit);
      assert.deepEqual(desk.all('term.close'), []);
      if (outcome === 'withdrawal') {
        desk.withdraw('s1');
        const exit = await phone.received.next('term.exit');
        assert.deepEqual([exit.ch, exit.reason], [2, 'not-opted-in']);
      } else if (outcome === 'owner stop') {
        stop = live.request('/api/v1/kill', { method: 'POST' });
        await eventually(async () => phone.closed(), 'owner kill must end the browser before the lock is released');
        assert.deepEqual(phone.received.all('term.exit').map(f => [f.ch, f.reason]), [[2, 'restrictive-pending']]);
        await desk.closed;
        assert.deepEqual(desk.all('kill'), []);
      } else if (outcome === 'redial') {
        clock.advance(2_000);
        assert.equal((await desk.next('err')).code, 'broker-generation-unconfirmed');
      }
    });
    if (stop) {
      clock.advance(2_000);
      assert.equal((await stop).status, 200);
      assert.equal(live.controlState.snapshot().killed, true);
      assert.deepEqual(output(), prefix);
      return;
    }
    if (outcome === 'redial') await eventually(async () => await ready() === 200, 'no recovery after the cut');
    else await beat(500);
    if (outcome === 'withdrawal') {
      await desk.next('authority.renew');
      assert.equal(desk.all('term.open').length, 1);
      assert.equal(phone.received.all('term.exit').length, 1);
      assert.deepEqual(output(), prefix);
      return;
    }
    const next = outcome === 'redial'
      ? await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, epoch) : desk;
    const request = await next.opening();
    assert.deepEqual([request.afterSeq, request.receivedSegBytes], [1, 0]);
    next.keep('s1', lines.slice(0, 3));
    next.replay(3);
    next.output(lines[3]);
    await phone.received.next('term.out', frame => frame.lastSeq === 4);
    assert.deepEqual(output(), lines.map((text, i) => [2, i + 1, text]));
    for (const type of ['term.exit', 'term.gap', 'err']) assert.deepEqual(phone.received.all(type), []);
    assert.deepEqual(phone.received.all('term.opened').map(f => f.gap), [false, false]);
  });
}

async function cut(site: Awaited<ReturnType<typeof controlledSite>>, change?: (actor: pg.Client) => Promise<void>, writing = false) {
  const { clock, phone, desk, ready } = site;
  await blockHeartbeat(clock, async actor => {
    if (writing) {
      clock.advance(3_900);
      desk.output('withheld');
      await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
      assert.deepEqual(phone.received.all('term.exit'), []);
    }
    clock.advance(writing ? 1_100 : 5_000);
    await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
    assert.equal((await desk.next('err')).code, 'broker-generation-unconfirmed');
    assert.equal(await ready(), 503);
    await change?.(actor);
  });
}

for (const [change, refusal, latches, workerCode] of [
  ['owner stop', 'killed', ['killed'], 'handshake_busy'],
  ['owner removal with quarantine', 'killed', ['killed', 'quarantined'], 'public-key-revoked'],
  ['quarantine', 'node-quarantined', ['quarantined'], 'node-quarantined'],
  ['pinned key revocation', 'public-key-revoked', [], 'public-key-revoked'],
] as const) {
  test(`the first returning heartbeat enforces an external ${change} before any output`, { skip }, async t => {
    const site = await controlledSite(t);
    const { live, desk, phone, ready, status } = site;
    const before = live.controlState.snapshot();
    const stop = refusal === 'killed';
    const removal = change === 'owner removal with quarantine';
    const quarantine = removal || change === 'quarantine';
    const history = stop ? { reason: 'owner-kill', at: site.clock.now() } : null;
    const pinned = computeKeyFingerprint(live.config.publicKey);
    // A nonempty ban list on a stop removes all registered links, including the pinned one.
    const revoked = change === 'owner stop' ? [] : quarantine ? ['other-key'] : [pinned];
    const states = phone.received.all('conn.state').length;
    await cut(site, async actor => {
      // The other writer holds the row lock. Its commit lets the waiting
      // heartbeat proceed. No refresh, second heartbeat or permit can intervene.
      const changed = await actor.query(controlStateRestrictSql, [stop, quarantine, orderId, quarantine, revoked, new Date(), history]);
      assert.equal(Number(changed.rows[0].state_generation), before.stateGeneration + 1);
      assert.equal(live.controlState.snapshot().stateGeneration, before.stateGeneration);
    }, true);
    await eventually(async () => (await status()).brokerGenerationConfirmedAgeMs === 0, 'no returning heartbeat');
    const snap = live.controlState.snapshot();
    assert.equal(snap.bootId, before.bootId);
    assert.equal(snap.brokerGeneration, before.brokerGeneration);
    assert.equal(snap.stateGeneration, before.stateGeneration + 1);
    assert.deepEqual([snap.killed, snap.quarantined, snap.overlapObserved], [stop, quarantine, quarantine]);
    assert.deepEqual(snap.revokedNodeFingerprints, removal ? [pinned, ...revoked] : revoked);
    assert.deepEqual(snap.lastStop ?? null, history);
    assert.equal(await ready(), 503);
    const first = await phone.received.next('conn.state', frame => !frame.brokerFencePending);
    assert.equal(first.stateGeneration, String(snap.stateGeneration));
    assert.deepEqual(first.latches, latches);
    if (stop) assert.deepEqual([first.persisted, first.orderId], [true, orderId]);
    assert.ok(phone.received.all('conn.state').slice(states).every(frame => !frame.controlGrant && (!latches.length || frame.mode === 'restricted')));
    phone.observe(3);
    assert.equal((await phone.received.next('err', frame => frame.ch === 3)).code, latches.length ? refusal : 'not-available');
    assert.deepEqual(phone.received.all('term.exit').map(frame => [frame.ch, frame.reason]),
      [[2, removal ? 'public-key-revoked' : refusal]]);
    const rejected = await workstation(t, live, ['s1'], 'err');
    // The page sees the durable stop. The paired worker must keep retrying.
    assert.equal(rejected.first.code, workerCode);
    if (workerCode === 'handshake_busy') assert.deepEqual([rejected.first.retryable, rejected.first.retryAfterMs], [true, 5000]);
    else assert.equal(rejected.first.retryable, false);
    assert.deepEqual(rejected.all('ready'), []);
    assert.deepEqual(rejected.all('state.active'), []);
    assert.deepEqual(rejected.all('term.open'), []);
    assert.deepEqual(phone.received.all('term.out'), []);
    assert.equal(desk.typed(), '');
  });
}

for (const reason of ['broker-superseded', 'killed', 'public-key-revoked'] as const) {
  test(`held output closes on ${reason} before the first returning workstation record`, { skip }, async t => {
    const links = t.mock.method(RemoteBroker.prototype, 'connectTrunk');
    const { live, clock, phone, desk, status, ready } = await controlledSite(t);
    const oldLink = links.mock.calls[0].result!;
    await blockHeartbeat(clock, async (actor, first) => {
      clock.advance(1_500);
      await blockedBackend(actor, first);
      clock.advance(1_500);
      assert.equal(await ready(), 503);
      desk.output('withheld');
      await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
      assert.deepEqual(phone.received.all('term.exit'), []);
      assert.equal((await status()).superseded, false);
      if (reason !== 'broker-superseded') {
        const keys = reason === 'public-key-revoked' ? [computeKeyFingerprint(live.config.publicKey)] : [];
        await actor.query(controlStateRestrictSql, [reason === 'killed', false, orderId, false, keys, new Date(), null]);
      }
    });
    const takeover = reason === 'broker-superseded';
    if (takeover) {
      const next = await timedSite(t);
      assert.equal(next.live.controlState.snapshot().brokerGeneration, live.controlState.snapshot().brokerGeneration + 1);
    }
    // The old socket is still live at 5 s. Return before the lease watchdog.
    clock.advance(500);
    await eventually(async () => {
      const state = await status();
      return takeover ? state.superseded : state.brokerGenerationConfirmedAgeMs === 0;
    }, 'the old heartbeat did not return');
    assert.equal((await status()).superseded, takeover);
    desk.output('after');
    // Also deliver an already decoded record even if the transport has closed.
    oldLink.receive({ t: 'term.out', ch: 2, sid: 's1', incarnation: 'inc-1',
      firstSeq: 2, lastSeq: 2, seg: 0, segLast: true, dataB64: 'YQ==' });
    if (takeover) {
      await eventually(async () => phone.closed(), 'supersession left the browser open');
      assert.deepEqual(phone.received.all('term.exit'), []);
      const retry = phone.received.all('err').at(-1);
      assert.deepEqual(retry, { v: 1, s: retry?.s, t: 'err', ch: 2, code: reason, retryable: true, resuming: true });
      assert.equal((links.mock.calls[0].this as RemoteBroker).needsReconfirmation(), false);
    } else {
      await phone.received.next('term.exit');
      assert.deepEqual(phone.received.all('term.exit').map(f => [f.ch, f.reason]), [[2, reason]]);
    }
    assert.deepEqual(phone.received.all('term.out'), []);
    assert.equal(desk.all('term.open').length, 1);
    assert.equal(await ready(), 503);
  });
}

test('broker-superseded reconnects the mounted terminal to its successor without a gesture with the same cookie and cursor', { skip }, async t => {
  const { browserFixture, button } = await import('./fixtures/ui/browser.ts');
  const { mountRemote } = await import('../src/ui/catalogue/index.ts');
  await setup();
  const keys = siteKeys();
  const old = await timedSite(t, undefined, keys);
  await old.activate();
  const { tenantId, ownerUserId: userId } = old.live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const desk = await workstation(t, old.live, ['s1']);
  const page = browserFixture();
  const routes = [old.live];
  const received: BrowserFrame[][] = [];
  const sent: BrowserRecord[][] = [];
  const retries: (() => void)[] = [];
  const closed: number[] = [];
  const app = mountRemote(page.root, {
    terminal: page.terminal, autoReconnect: true, fetchImpl: async () => new Response(null, { status: 404 }),
    schedule(_ms, retry) { retries.push(retry); return () => {}; },
    connect(handlers) {
      const site = routes.shift()!;
      const socket = new WebSocket(`ws://127.0.0.1:${site.publicPort}/ws/v1`, { headers: old.live.headers() });
      const frames: BrowserFrame[] = [];
      const records: BrowserRecord[] = [];
      received.push(frames);
      sent.push(records);
      socket.on('open', handlers.open);
      socket.on('message', data => {
        const frame = JSON.parse(String(data)) as BrowserFrame;
        frames.push(frame);
        handlers.frame(frame, Buffer.byteLength(String(data)));
      });
      socket.on('close', code => { closed.push(code); handlers.close({ code }); });
      return {
        close() { socket.close(); },
        send(record) {
          records.push(record);
          socket.send(JSON.stringify({ v: 1, s: records.length, ...record }));
          return true;
        },
      };
    },
  });
  t.after(async () => { app.dispose(); await page.window.happyDOM.close(); });
  await eventually(async () => received[0].some(f => f.t === 'cat.snapshot.end'), 'missing initial catalogue');
  button(page.root, 'Work in s1').click();
  await desk.opening();
  desk.output('before');
  const screen = () => Buffer.concat(page.surfaces[0].chunks).toString();
  await eventually(async () => screen() === 'before', 'the first line was not painted');

  const next = await timedSite(t, undefined, keys);
  old.clock.advance(2_000);
  await eventually(async () => retries.length === 1, 'the old browser did not reconnect');
  assert.deepEqual(closed, [1001]);
  assert.equal((await old.status()).superseded, true);
  desk.output('old');
  assert.deepEqual(received[0].filter(f => f.t === 'term.exit' || f.t === 'term.out').map(f => f.t), ['term.out']);
  assert.deepEqual(received[0].filter(f => f.t === 'err').map(f => [f.code, f.retryable, f.resuming]),
    [['broker-superseded', true, true]]);
  routes.push(next.live);
  retries.shift()!();
  await eventually(async () => received[1].some(f => f.t === 'conn.state' && f.brokerFencePending), 'no successor hold');
  assert.deepEqual((await next.status()).latches, []);
  page.surfaces[0].callbacks.key('x');
  assert.deepEqual(sent[1].filter(r => r.ch !== 1), []);
  await next.activate();
  const back = await workstation(t, next.live, null);
  await back.next('credit', f => f.ch === 1);
  assert.deepEqual(back.all('term.open'), []);
  assert.equal(screen(), 'before');
  back.list(['s1']);
  const open = await back.opening();
  // « before » is still on screen: the page asks for what follows it, once.
  assert.deepEqual([open.sid, open.mode, open.afterSeq, open.receivedSegBytes], ['s1', 'observe', 1, 0]);
  back.keep('s1', ['before', 'after']);
  back.replay(2);
  await eventually(async () => screen() === 'beforeafter', 'the terminal did not come back');
  assert.equal(page.surfaces.length, 1);
  assert.deepEqual(received[1].filter(f => f.t === 'term.out').map(f => f.firstSeq), [2]);
  assert.deepEqual(sent[1].filter(r => r.t !== 'credit').map(r => r.t), ['resume']);
  assert.equal(back.typed(), '');
});

for (const shared of [true, false]) {
  test(`a first open during silence waits for the locked heartbeat and a ${shared ? 'matching' : 'withdrawn'} share`, { skip }, async t => {
    await setup();
    const { live, activate, clock, ready } = await timedSite(t);
    await activate();
    const { tenantId, ownerUserId: userId, nodeId } = live.config;
    await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
    const desk = await workstation(t, live, ['s1']);
    const { send, frames } = await observingPage(t, live);
    const credit = { t: 'credit', receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 } as const;
    send({ ...credit, ch: 1 });
    await eventually(async () => frames.some(f => f.t === 'cat.snapshot.part' && f.rows.some(r => r.sid === 's1')), 'no shared row');
    const open = { t: 'term.open', ch: 2, sid: 's1', nodeId, mode: 'control',
      afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 } as const;
    const key = { t: 'term.in', ch: 2, sid: 's1', generation: 1, incarnation: 'inc-1', epoch: 1,
      inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' } as const;
    const release = t.mock.method(RemoteBroker.prototype, 'reconfirmObservations');
    await blockHeartbeat(clock, async (actor, first) => {
      clock.advance(1_500);
      await blockedBackend(actor, first);
      clock.advance(1_500);
      assert.equal(await ready(), 503);
      send(open);
      send({ ...credit, ch: 2 });
      send(key);
      await eventually(async () => frames.some(f => f.t === 'err'), 'no hold');
      const hint = frames.find(f => f.t === 'err');
      assert.deepEqual([hint?.code, hint?.retryable, hint?.resuming], ['broker-generation-unconfirmed', true, true]);
      assert.equal(release.mock.callCount(), 0);
      clock.advance(2_000);
      await desk.next('err');
      assert.deepEqual(desk.all('term.open'), []);
      assert.deepEqual(desk.all('credit').filter(f => f.ch !== 1), []);
    });
    await eventually(async () => await ready() === 200, 'no locked renewal');
    assert.equal(release.mock.callCount(), 1);
    const next = await workstation(t, live, null);
    await next.next('credit', f => f.ch === 1);
    send(open);
    send(key);
    clock.advance(2_000);
    await next.next('authority.renew');
    assert.deepEqual(next.all('term.open'), []);
    assert.deepEqual(next.all('credit').filter(f => f.ch !== 1), []);
    assert.equal(frames.some(f => f.t === 'term.opened' || f.t === 'term.exit' || f.t === 'term.out'), false);
    next.list(shared ? ['s1'] : []);
    if (shared) {
      const request = await next.opening();
      assert.deepEqual([request.mode, request.afterSeq, request.receivedSegBytes], ['observe', null, 0]);
      next.output('first');
      await eventually(async () => frames.some(f => f.t === 'term.out'), 'no output');
      assert.deepEqual(frames.filter(f => f.t === 'term.opened').map(f => f.ch), [2]);
    } else {
      await eventually(async () => frames.some(f => f.t === 'term.exit'), 'no notification of withdrawal');
      assert.deepEqual(frames.filter(f => f.t === 'term.exit').map(f => f.reason), ['not-opted-in']);
      assert.deepEqual(next.all('credit').filter(f => f.ch !== 1), []);
    }
    assert.equal(next.all('term.open').length, Number(shared));
    assert.equal(frames.filter(f => f.t === 'term.out').length, Number(shared));
    for (const action of ['term.in', 'term.ctl']) assert.deepEqual([...desk.all(action), ...next.all(action)], []);
  });
}

test('a held open inside a valid lease waits for the locked heartbeat even when readiness is green', { skip }, async t => {
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const { live, phone, desk, clock, ready } = await controlledSite(t, pool);
  desk.refuse('host-unavailable');
  phone.observe(3);
  const waiting = await phone.received.next('err', frame => frame.ch === 3);
  assert.deepEqual([waiting.retryable, waiting.resuming], [true, true]);
  desk.refuse();
  const client = await pool.connect();
  const query = client.query.bind(client);
  const release = Promise.withResolvers<void>();
  let locked = false;
  t.mock.method(client, 'query', async (sql: string, args?: unknown[]) => {
    const answer = await query(sql, args);
    if (sql.endsWith('for share')) {
      locked = true;
      await release.promise;
    }
    return answer;
  });
  client.release();
  try {
    clock.advance(2_000);
    await eventually(async () => locked, 'the held open did not require a locked read');
    await asRole(app, actor => assert.rejects(actor.query('select * from remote.v1_control_state for update nowait'),
      { code: '55P03' }));
    assert.equal((await health(live, 'readyz')).status, 200);
    assert.equal(await ready(), 200);
    assert.equal(desk.all('term.open').length, 2);
    assert.equal(phone.received.all('term.opened').length, 1);
  } finally { release.resolve(); }
  await phone.received.next('term.opened', frame => frame.ch === 3);
  assert.equal(desk.all('term.open').length, 3);
});

test('a close write failing in the locked heartbeat leaves the next link waiting for its list', { skip }, async t => {
  const links = t.mock.method(RemoteBroker.prototype, 'connectTrunk');
  const { live, clock, phone, desk, beat, epoch } = await controlledSite(t);
  const socket = links.mock.calls[0].arguments[1];
  const write = socket.write;
  let failed = false;
  socket.write = frame => {
    if (frame.t !== 'term.close') return write(frame);
    failed = true;
    return false;
  };
  await blockHeartbeat(clock, async (actor, first) => {
    clock.advance(1_500);
    await blockedBackend(actor, first);
    clock.advance(1_500);
    desk.output('withheld');
    await phone.received.next('conn.state', f => f.reason === 'broker-generation-unconfirmed');
  });
  await beat(500);
  assert.equal(failed, true);
  const next = await workstation(t, live, null, 'state.active', undefined, undefined, undefined, epoch);
  await next.next('credit', f => f.ch === 1);
  await beat();
  await next.next('authority.renew');
  assert.deepEqual(next.all('term.open'), []);
  assert.deepEqual(next.all('credit').filter(f => f.ch !== 1), []);
  assert.deepEqual(phone.received.all('term.out'), []);
  next.list(['s1']);
  assert.equal((await next.opening()).afterSeq, null);
  assert.equal(next.all('term.open').length, 1);
});

test('the locked heartbeat closes a session expiring before its timer runs', { skip }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { live, clock, desk } = await controlledSite(t);
  const connect = RemoteBroker.prototype.connectBrowser;
  t.mock.method(RemoteBroker.prototype, 'connectBrowser', function (this: RemoteBroker, ...args: Parameters<typeof connect>) {
    args[0] = { ...args[0], expiresAt: clock.now() + 2_001 };
    return connect.apply(this, args);
  });
  const page = await observingPage(t, live);
  desk.refuse('host-unavailable');
  page.send({ t: 'term.open', ch: 2, sid: 's1', nodeId: live.config.nodeId, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  await eventually(async () => page.frames.some(f => f.t === 'err' && f.resuming), 'no held open');
  const releases = t.mock.method(RemoteBroker.prototype, 'reconfirmObservations');
  clock.advance(2_000);
  // PostgreSQL answers a millisecond later, ahead of the event loop's expiry timer.
  const now = clock.now;
  clock.now = () => now() + 1;
  await desk.next('authority.renew');
  assert.equal(releases.mock.callCount(), 1);
  assert.equal((releases.mock.calls[0].this as RemoteBroker).needsReconfirmation(), false);
  await eventually(async () => page.frames.some(f => f.t === 'term.exit'), 'no expiry at release');
  assert.deepEqual(page.frames.filter(f => f.t === 'term.exit').map(f => f.reason), ['session-expired']);
  assert.equal(page.frames.some(f => f.t === 'term.out'), false);
});

test('a pending restriction ends a held observation before PostgreSQL unlocks', { skip }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { live, phone } = await controlledSite(t);
  await asRole(app, async actor => {
    await actor.query('begin');
    await actor.query('select * from remote.v1_control_state for update');
    const pending = live.controlState.restrict('killed', { revokeAdditionalKeys: ['other-key'] });
    try {
      assert.equal(live.controlState.snapshot().persisted, false);
      t.mock.timers.tick(1_000);
      phone.observe(3);
      await phone.received.next('err', f => f.ch === 3);
      assert.deepEqual(phone.received.all('term.exit').map(f => [f.ch, f.reason]), [[2, 'restrictive-pending']]);
      assert.deepEqual(phone.received.all('term.out'), []);
    } finally {
      await actor.query('commit');
    }
    assert.equal((await pending).persisted, true);
  });
});

test('the same browser resumes read-only and needs fresh control and step-up', { skip }, async t => {
  const site = await controlledSite(t);
  const { live, phone, epoch, acquire } = site;
  const owner = live.controlState.snapshot();
  assert.equal(phone.received.all('conn.state').at(-1)?.controlGrant, true);
  await cut(site);
  const resumed = await phone.received.next('conn.state', frame => frame.mode === 'full');
  assert.equal(resumed.controlGrant, false);
  assert.equal(resumed.grantExpiresAtMs, undefined);
  assert.equal(live.controlState.snapshot().bootId, owner.bootId);
  assert.equal(live.controlState.snapshot().brokerGeneration, owner.brokerGeneration);
  const next = await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, epoch);
  await next.opening();
  next.output('read only');
  const output = await phone.received.next('term.out');
  assert.equal(Buffer.from(String(output.dataB64), 'base64').toString(), 'read only');
  phone.type(epoch, 1);
  assert.equal((await phone.received.next('term.in.ack')).reason, 'stale-epoch');
  assert.deepEqual(next.all('term.ctl'), []);
  assert.equal(next.typed(), '');
  const fresh = await acquire(); // This same socket must receive refused-step-up-required first.
  assert.ok(fresh > epoch);
  assert.equal(next.all('term.ctl').length, 1);
  phone.type(fresh, 1);
  assert.equal((await next.next('term.in')).epoch, fresh);
  assert.equal(next.typed(), 'a');
});

test('a continuous but wrong UTC offset cannot renew until a fresh database time proof', { skip }, async t => {
  await setup();
  let offset = 60_000;
  const clock = { ...systemClock, now: () => Date.now() + offset };
  const live = await liveRuntime(t, {}, { app: url(app), writer: url(writer) }, {
    clock, brokerGeneration: undefined, controlStateStore: undefined,
    qualifiedClock: createLinuxQualifiedClock({ verifiedUtcErrorBoundMs: 100, now: clock.now }),
  });
  const ready = async () => (await health(live, 'readyz/control')).status;
  await sleep(8_500);
  assert.equal(await ready(), 503);
  assert.equal((await workstation(t, live, [], 'err')).first.code, 'broker-generation-unconfirmed');
  offset = 0;
  await eventually(async () => await ready() === 200, 'no verified renewal');
  await workstation(t, live, []);
  assert.deepEqual((await (await health(live, 'healthz/control')).json()).latches, []);
});

for (const fault of ['a boot clock jump during retry', 'a boot clock jump before retry', 'host sleep', '20 s host sleep without a DB stall'] as const) {
  test(`${fault} holds until a locked heartbeat without a gesture`, { skip }, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const site = await controlledSite(t);
    const { live, status, ready, phone, desk, epoch } = site;
    desk.output('before');
    await phone.received.next('term.out');
    t.mock.timers.tick(1_000); // Establish continuity before the machine sleeps.
    const states = phone.received.all('conn.state').length;
    if (fault === '20 s host sleep without a DB stall') {
      // UTC and BOOTTIME move ahead together. No callbacks run and
      // CLOCK_MONOTONIC does not advance while the host is asleep.
      const awake = site.clock.now;
      site.clock.now = () => awake() + 20_000;
      site.suspend(20_000);
      await site.beat();
    } else {
      if (fault === 'a boot clock jump before retry') site.jump(10_000);
      await cut(site, async () => {
        if (fault === 'a boot clock jump during retry') site.jump(10_000);
        if (fault === 'host sleep') site.suspend(7_000);
      });
    }
    await eventually(async () => (await status()).brokerGenerationConfirmedAgeMs === 0, 'no returning heartbeat');
    // The socket can run before the overdue one-second sweep.
    assert.equal(await ready(), 503);
    assert.deepEqual((await status()).latches, []);
    t.mock.timers.tick(1_000);
    assert.equal(await ready(), 503);
    assert.ok(phone.received.all('conn.state').slice(states).every(frame => frame.mode === 'restricted'));
    await eventually(async () => inspect(async client => {
      const row = (await client.query(`select recovery_required, exists(select from audit.events
        where event = 'clock-uncertain' and payload->>'reason' = 'clock') as logged from remote.v1_control_state`)).rows[0];
      assert.equal(row.recovery_required, false);
      return row.logged;
    }), 'the clock loss must be audited without a latch');
    assert.equal((await workstation(t, live, [], 'err')).first.code, 'broker-generation-unconfirmed');
    assert.deepEqual(phone.received.all('term.exit'), []);
    const errors = phone.received.all('err').length;
    phone.type(epoch, 1);
    phone.stop();
    const response = await live.request('/api/v1/chat/messages/turn/approvals/choice', {
      method: 'POST', body: JSON.stringify({ decision: 'allow-once', argsDigest: 'a'.repeat(64) }),
      headers: { 'X-Remote-View': String(phone.opened.chatViewRef), 'X-Remote-Epoch': String(epoch),
        'X-Remote-Revision': '1', 'Content-Type': 'application/json', 'Idempotency-Key': epoch + ':abcdefghijklmnop' },
    });
    assert.equal(response.status, 403);
    await eventually(async () => phone.received.all('err').length >= errors + 2, 'no refusal for input and stop');
    assert.ok(phone.received.all('err').every(f => f.code === 'broker-generation-unconfirmed' && f.retryable && f.resuming));
    assert.equal(phone.received.all('term.out').length, 1);
    await site.beat();
    assert.equal(await ready(), 200);
    const next = await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, epoch);
    const request = await next.opening();
    assert.deepEqual([request.mode, request.afterSeq, request.receivedSegBytes], ['observe', 1, 0]);
    next.keep('s1', ['before', 'during']);
    next.replay(2);
    await phone.received.next('term.out', frame => frame.lastSeq === 2);
    assert.deepEqual(phone.received.all('term.out').map(f => [f.ch, f.firstSeq]), [[2, 1], [2, 2]]);
    assert.deepEqual(phone.received.all('term.exit'), []);
    for (const action of ['term.in', 'term.stop', 'sx.permission']) assert.deepEqual([...desk.all(action), ...next.all(action)], []);
    assert.deepEqual(next.all('term.ctl'), []);
  });
}

for (const order of ['before the first successor heartbeat', 'after the first successor heartbeat',
  'with a delayed committed reply', 'with a discarded reply'] as const) {
  test(`the old boot fences itself when it returns ${order}`, { skip }, async t => {
    const pool = new pg.Pool({ connectionString: url(app), max: 1 });
    const old = await controlledSite(t, pool);
    const owner = old.live.controlState.snapshot();
    const states = old.phone.received.all('conn.state').length;
    const delayResponse = order.startsWith('with');
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    let held = false;
    let reply: pg.QueryResult | undefined;
    // The first attempt is blocked in PG. Intercept only the fresh socket
    // that replaces it, either before the CAS or after the real commit.
    pool.once('connect', client => {
      const query = client.query.bind(client);
      t.mock.method(client, 'query', async (sql: string, args: unknown[]) => {
        assert.equal(sql, brokerHeartbeatSql);
        if (delayResponse) reply = await query(sql, args);
        held = true;
        await release.promise;
        reply ??= await query(sql, args);
        return reply;
      }, { times: 1 });
    });
    await cut(old);
    await eventually(async () => held, 'the retry did not reach the new connection');
    if (delayResponse) assert.equal(reply?.rows[0].boot_id, owner.bootId);
    const successor = await timedSite(t);
    const next = successor.live.controlState.snapshot();
    assert.equal(next.brokerGeneration, owner.brokerGeneration + 1);
    assert.notEqual(next.bootId, owner.bootId);
    assert.equal(next.mode, 'active');
    assert.equal(await successor.ready(), 503);
    if (order === 'after the first successor heartbeat') await successor.beat();
    if (order === 'with a discarded reply') {
      old.clock.advance(1_500);
      await eventually(async () => pool.totalCount === 0, 'the late connection was not discarded');
    }
    assert.equal(await old.ready(), 503);
    release.resolve();
    if (order === 'with a discarded reply') {
      assert.equal(await old.ready(), 503);
      old.clock.advance(500);
    }
    await eventually(async () => {
      assert.equal(await old.ready(), 503, 'a stale reply reopened the old site');
      return (await old.status()).superseded;
    }, 'the old broker did not fence itself');
    assert.equal(reply?.rowCount, delayResponse ? 1 : 0);
    await old.phone.received.next('conn.state', frame => frame.reason === 'broker-superseded');
    assert.ok(old.phone.received.all('conn.state').slice(states).every(frame => frame.mode === 'restricted'));
    if (order !== 'after the first successor heartbeat') await successor.beat();
    old.clock.advance(10_000);
    assert.equal((await old.status()).superseded, true);
    assert.equal(await old.ready(), 503);
    assert.equal((await workstation(t, old.live, [], 'err')).first.code, 'broker-generation-unconfirmed');
    await assertLeaseCause('superseded');
  });
}

test('the resume read excludes a competing writer only within the original heartbeat budget', { skip }, async t => {
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const old = await controlledSite(t, pool);
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let locked = false;
  pool.once('connect', client => {
    const query = client.query.bind(client);
    t.mock.method(client, 'query', async (sql: string, args?: unknown[]) => {
      const result = await query(sql, args);
      if (sql === brokerHeartbeatSql) old.clock.advance(900);
      if (sql.endsWith('for share')) {
        assert.equal(result.rowCount, 1);
        locked = true;
        await release.promise;
      }
      return result;
    });
  });
  await cut(old);
  await eventually(async () => locked, 'no confirmation read');
  old.clock.advance(599);
  assert.equal(await old.ready(), 503);
  const compete = 'select 1 from remote.v1_control_state for update nowait';
  await asRole(app, client => assert.rejects(client.query(compete), { code: '55P03' }));
  old.clock.advance(1);
  await eventually(async () => pool.totalCount === 0, 'the 1500 ms deadline did not discard the socket');
  const successor = await timedSite(t);
  assert.equal(successor.live.controlState.snapshot().mode, 'active');
  release.resolve();
  assert.equal(await old.ready(), 503);
  old.clock.advance(500);
  await eventually(async () => (await old.status()).superseded, 'the successor must fence the old boot');
  assert.equal(await old.ready(), 503);
});

test('one silent heartbeat backend for 10 seconds preserves the original grant', { skip }, async t => {
  await setup();
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const live = await site(t, pool);
  const { tenantId, ownerUserId: userId } = live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const desk = await workstation(t, live, ['s1']);
  const key = await take(t, live);
  const pid = (await pool.query('select pg_backend_pid() as pid')).rows[0].pid;
  await inspect(async client => {
    // Block only this PID, before UPDATE takes a row lock. The discarded
    // backend can finish its statement only after this session disconnects.
    await client.query('select pg_advisory_lock($1)', [pid]);
    await client.query(`create function remote.hold_heartbeat() returns trigger language plpgsql as $$
      begin
        if pg_backend_pid() = ${pid} then perform pg_advisory_xact_lock(${pid}); end if;
        return null;
      end $$;
      create trigger hold_heartbeat before update of heartbeat_at on remote.v1_control_state
        for each statement execute function remote.hold_heartbeat()`);
    const waiting = async () => (await client.query(
      "select 1 from pg_locks where pid = $1 and locktype = 'advisory' and not granted", [pid])).rowCount === 1;
    await eventually(waiting, 'the original heartbeat must be waiting on its own backend');
    const start = Date.now();
    for (const offset of [2_000, 6_000, 10_000]) {
      await sleep(Math.max(0, start + offset - Date.now()));
      assert.ok(await waiting());
      assert.equal((await health(live, 'readyz/control')).status, 200);
      key();
      await desk.next('term.in');
    }
    assert.equal(desk.typed(), 'aaa');
    assert.notEqual((await pool.query('select pg_backend_pid() as pid')).rows[0].pid, pid);
  });
  assert.deepEqual((await (await health(live, 'healthz/control')).json()).latches, []);
});

test('a discarded heartbeat result cannot merge its PostgreSQL row after the retry', { skip }, async t => {
  await setup();
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const release = Promise.withResolvers<void>();
  const merged: unknown[] = [];
  const discarded: pg.Client[] = [];
  pool.on('remove', client => discarded.push(client));
  const generation = createBrokerGeneration({ pool, hooks: {
    onHeartbeatRow: row => merged.push(row.heartbeat_at),
    onGenerationLost: () => assert.fail('unexpected loss'),
    onSuperseded: () => assert.fail('unexpected takeover'),
  } });
  t.after(async () => { release.resolve(); await generation.close(); });
  assert.equal((await generation.claim()).kind, 'claimed');
  const first = await pool.connect();
  const query = first.query.bind(first);
  // Hold delivery after the real CAS committed, even across release(true).
  const held = t.mock.method(first, 'query', async (sql: string, values: unknown[],
    callback?: (error: null, result: pg.QueryResult) => void) => {
    const reply = await query(sql, values);
    assert.equal(sql, brokerHeartbeatSql);
    await release.promise;
    callback?.(null, reply);
    return reply;
  }, { times: 1 });
  first.release();
  generation.start();
  await eventually(async () => held.mock.callCount() === 1, 'the heartbeat was not sent');
  await sleep(1_750);
  assert.ok(discarded.includes(first));
  assert.equal(merged.length, 2, 'the claim and immediate retry must both have committed');
  const deadline = generation.state().authorityExpiresAtMs;
  release.resolve();
  const old = await held.mock.calls[0].result;
  await sleep(20);
  assert.ok(!merged.includes(old.rows[0].heartbeat_at));
  assert.equal(generation.state().authorityExpiresAtMs, deadline);
});

async function assertLeaseCause(reason: string) {
  const receipts = await inspect(client => client.query(`select event, payload->>'reason' as cause from audit.events
    where event in ('broker-authority-expired', 'broker-generation-unconfirmed', 'broker-superseded', 'audit-probe')`));
  assert.ok(receipts.rows.some(row => row.cause === reason), JSON.stringify(receipts.rows));
}

test('a server refused new PostgreSQL connections can resume only its own boot', { skip }, async t => {
  await setup();
  const live = await site(t, new pg.Pool({ connectionString: url(app), max: 1, maxUses: 1 }));
  const desk = await workstation(t, live, []);
  await admin(client => client.query(`alter role ${app} nologin`));
  try {
    await assert.rejects(connect(url(app)), { code: '28000' });
    await sleep(8_000);
    assert.equal((await health(live, 'readyz/control')).status, 503);
    assert.equal((await health(live, 'livez')).status, 200);
    assert.equal((await desk.next('err')).retryable, true);
  } finally { await admin(client => client.query(`alter role ${app} login`)); }
  await eventually(async () => (await health(live, 'readyz/control')).ok, 'the same boot should resume');
  await assertLeaseCause('no-answer');
  await workstation(t, live, []);
});

test('a server taking the lease under the lock permanently fences the old server and resumes alone', { skip }, async t => {
  await setup();
  const old = await site(t);
  await workstation(t, old, []);
  const lock = await connect(url(app));
  t.after(() => lock.end());
  await lock.query('begin');
  await lock.query('lock table remote.v1_control_state in access exclusive mode');
  await sleep(8_000);
  // The contender performs its real claim while the old heartbeat is blocked.
  const successor = await site(t, {
    query: (async (sql: string, args: unknown[]) => {
      const result = await lock.query(sql, args);
      if (sql === brokerClaimSql) await lock.query('commit');
      return result;
    }) as BrokerGenerationPool['query'],
  });
  const status = async () => (await health(old, 'healthz/control')).json();
  assert.equal((await status()).superseded, true);
  await assertLeaseCause('superseded');
  assert.equal((await health(successor, 'readyz/control')).status, 200);
  assert.equal((await health(successor, 'readyz')).status, 200);
  assert.deepEqual((await (await health(successor, 'healthz/control')).json()).latches, []);
  assert.equal((await health(old, 'readyz/control')).status, 503);
  assert.equal((await status()).superseded, true);
  assert.equal((await workstation(t, old, [], 'err')).first.code, 'broker-generation-unconfirmed');
});

test('two successive rollouts each verify the original pairing without a latch', { skip }, async t => {
  await setup();
  const keys = siteKeys();
  let previous: Awaited<ReturnType<typeof timedSite>> | undefined;
  for (let generation = 1; generation <= 3; generation++) {
    const next = await timedSite(t, undefined, keys);
    const { live, status, activate } = next;
    if (previous) {
      previous.clock.advance(8_000);
      await eventually(async () => (await previous!.status()).superseded, 'previous owner still serving');
      await previous.live.stop();
    }
    assert.deepEqual((await status()).latches, []);
    assert.equal((await status()).brokerGeneration, String(generation));
    await activate();
    await workstation(t, live, []);
    previous = next;
  }
});

test('an owner stop during an audit outage needs a durable probe then a passkey', { skip }, async t => {
  await setup();
  const live = await site(t);
  await inspect(client => client.query(`revoke insert on audit.events from ${writer}`));
  try {
    assert.equal((await live.request('/api/v1/kill', { method: 'POST' })).status, 200);
    await eventually(async () => !(await (await health(live, 'healthz/control')).json()).audit, 'the audit gate must close');
  } finally { await inspect(client => client.query(`grant insert on audit.events to ${writer}`)); }
  await eventually(async () => inspect(async client =>
    (await client.query("select 1 from audit.events where event = 'audit-probe'")).rowCount! > 1),
  'the writer must recover without a startup probe or an acquire');
  assert.equal((await health(live, 'readyz/control')).status, 503);
  const state = await recover(t, live, 'reactivate');
  assert.equal(state.lastStop.reason, 'owner-kill');
  assert.ok(Number.isSafeInteger(state.lastStop.at));
  const stored = await inspect(client => client.query('select last_stop from remote.v1_control_state'));
  assert.deepEqual(stored.rows[0].last_stop, state.lastStop, 'the successful permit did not change the time of the stop');
  await inspect(async client => {
    await client.query(`revoke update on remote.v1_control_state from ${app}`);
    try { await live.stop(); }
    finally { await client.query(`grant update on remote.v1_control_state to ${app}`); }
    assert.equal((await client.query('select run_state from remote.v1_control_state')).rows[0].run_state, 'running');
    const receipts = await client.query("select payload from audit.events where event = 'clean-stop'");
    assert.equal(receipts.rowCount, 1);
    assert.equal(receipts.rows[0].payload.reason, 'marker-unconfirmed');
    assert.equal(receipts.rows[0].payload.outcome, 'uncertain');
  });
});

test('a silent enrollment read during entry permits a retry, a missing enrollment refuses it', { skip }, async t => {
  await setup();
  const live = await site(t);
  await silence(5, async () => {
    const { first } = await workstation(t, live, [], 'err');
    assert.equal(first.code, 'broker-generation-unconfirmed');
    assert.equal(first.retryable, true);
  }, true);
  const desk = await workstation(t, live, []);
  await inspect(client => client.query('delete from remote.cme_enrolments'));
  const revoked = await desk.next('err');
  assert.equal(revoked.code, 'public-key-revoked');
  assert.equal(revoked.retryable, false);
});

test('30 seconds of idle PostgreSQL silence: the first list resumes one tab and ends only the withdrawn share', { skip }, async t => {
  await setup();
  const live = await site(t);
  const { tenantId, ownerUserId: userId } = live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const shared = ['s1', 's2'];
  const desk = await workstation(t, live, shared);
  const removed = await tab(t, live, 's2');
  removed.credit();
  await desk.opening();
  const kept = await tab(t, live, 's1');
  kept.credit();
  await desk.opening();
  desk.output('before');
  await kept.received.next('term.out');
  await silence(30, async client => {
    desk.recheck();
    await eventually(async () => {
      await client.query('select pg_stat_clear_snapshot()');
      return !!(await client.query(`select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and query like '%cm_workspaces%'`)).rowCount;
    }, 'no workspace check blocked on PostgreSQL');
    await eventually(async () => (await health(live, 'readyz/control')).status === 503, 'authority was not fenced');
    await desk.next('err', frame => frame.code === 'broker-generation-unconfirmed');
    shared.pop(); // The disconnected workstation records an opt-out during the cut.
  });
  for (const page of [kept, removed]) {
    assert.deepEqual(page.received.all('term.exit'), []);
    assert.ok(page.received.all('conn.state').some(frame => frame.reason === 'broker-generation-unconfirmed'));
    assert.ok(page.received.all('err').some(frame => frame.ch === 2 && frame.retryable && frame.resuming));
  }
  await eventually(async () => (await health(live, 'readyz/control')).status === 200, 'no recovery after silence');
  const next = await workstation(t, live, null);
  await next.next('credit', frame => frame.ch === 1);
  await next.next('authority.renew');
  assert.deepEqual(next.all('term.open'), []);
  assert.deepEqual(next.all('credit').filter(frame => frame.ch !== 1), []);
  next.list(shared);
  const exit = await removed.received.next('term.exit');
  assert.deepEqual([exit.ch, exit.reason], [2, 'not-opted-in']);
  const request = await next.opening();
  assert.deepEqual([request.sid, request.afterSeq, request.receivedSegBytes], ['s1', 1, 0]);
  next.keep('s1', ['before', 'after']);
  next.replay(2);
  await kept.received.next('term.out', frame => frame.lastSeq === 2);
  assert.deepEqual(kept.received.all('term.exit'), []);
  assert.deepEqual(kept.received.all('term.out').map(frame => [frame.ch, frame.firstSeq]), [[2, 1], [2, 2]]);
  assert.deepEqual(next.all('term.open').map(frame => frame.sid), ['s1']);
  assert.deepEqual(removed.received.all('term.out'), []);
});

for (const seconds of [3, 5, 10]) {
  test(`a controlled workstation survives ${seconds} seconds of PostgreSQL silence without replaying input`, { skip }, async t => {
    await setup();
    const live = await site(t);
    const { tenantId, ownerUserId: userId } = live.config;
    await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
    const desk = await workstation(t, live, ['s1']);
    const key = await take(t, live);
    await silence(seconds, async client => {
      const start = Date.now();
      await sleep(2_000);
      key();
      await sleep(700);
      const waiting = await client.query(`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      assert.ok(waiting.rows[0].n > 0);
      assert.equal(desk.typed(), '');
      if (seconds === 10) {
        for (const offset of [6_000, 9_000]) {
          await sleep(Math.max(0, start + offset - Date.now()));
          key();
        }
        assert.equal((await health(live, 'readyz/control')).status, 503);
        assert.equal((await health(live, 'livez')).status, 200);
        assert.equal((await client.query("select 1 from audit.events where event = 'audit-probe'")).rowCount, 1);
      }
    });
    await eventually(async () => {
      const status = await (await health(live, 'healthz/control')).json();
      assert.deepEqual(status.latches, []);
      return status.audit && status.brokerGenerationConfirmedAgeMs < 2_000;
    }, 'the same boot did not regain authority and a working audit writer');
    if (seconds === 3) {
      // The original lease and the key's authorization can still be valid.
      await desk.next('term.in');
      assert.equal(desk.typed(), 'a');
      assert.equal((await health(live, 'readyz/control')).status, 200);
      return;
    }
    assert.equal(desk.typed(), '');
    if (seconds === 10) {
      const probes = await inspect(client => client.query("select 1 from audit.events where event = 'audit-probe'"));
      assert.ok(probes.rowCount! > 1, 'a fresh durable probe must precede the new passkey grant');
      await assertLeaseCause('timeout');
    }
    // Reconnect the same terminal. Its next grant must advance past the
    // lost epoch, which the broker quite deliberately refuses to reuse.
    const next = await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, 1);
    const freshKey = await take(t, live);
    assert.equal(next.typed(), '', 'no input from the old grant reaches the new lease');
    freshKey();
    await next.next('term.in');
    assert.equal(next.typed(), 'a');
    assert.equal((await health(live, 'readyz/control')).status, 200);
  });
}

/**
 * The exact neighbor-fingerprint query from the Job script, anchored by its
 * marker comment. The negative control runs the Job's own query rather than
 * a copy, so a typo in the Job fingerprint cannot pass unnoticed.
 */
function extractFingerprintSql(): string {
  const job = readFileSync(new URL('../deploy/k8s/base/migration-job.yaml', import.meta.url), 'utf8');
  const marker = '/* neighbor-fingerprint */';
  const at = job.indexOf(marker);
  assert.ok(at >= 0, 'the Job script carries the neighbor-fingerprint marker');
  const lineStart = job.lastIndexOf('\n', at) + 1;
  const lineEnd = job.indexOf('\n', at);
  assert.ok(lineEnd > lineStart, 'the fingerprint query fits on its marker line');
  const line = job.slice(lineStart, lineEnd);
  const first = line.indexOf('"');
  const last = line.lastIndexOf('"');
  assert.ok(first >= 0 && last > first, 'the fingerprint query is a quoted psql argument');
  const sql = line.slice(first + 1, last);
  assert.ok(sql.startsWith(marker) && sql.includes('string_agg'), 'the extracted text is the fingerprint query');
  return sql;
}

/** The Job's neighbor fingerprint: the exact query from the Job script. */
async function neighborFingerprint(): Promise<string> {
  const sql = extractFingerprintSql();
  return inspect(async (client) => {
    // The Job's query selects the hash without an alias.
    const { rows } = await client.query<Record<string, string>>(sql);
    const [fp] = Object.values(rows[0]);
    return fp;
  });
}

async function reconciledCount(): Promise<number> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      "select count(*)::text as n from audit.events where phase = 'outcome' and payload->>'reason' = 'reconciled-no-outcome'");
    return Number(rows[0].n);
  });
}

test('the merged migrations apply in the Job order and touch zero neighboring objects', { skip }, async () => {
  await resetDatabase();
  await ensurePlatformRoles();
  await seedNeighbor();
  const before = await neighborFingerprint();
  // Applied as the migration login, never as the superuser.
  await asMigration(async (client) => {
    await client.query(boundStepUp);
    await client.query(boundAudit);
    await client.query(boundEnrollment);
    await client.query(boundIdentity);
  });
  assert.equal(await neighborFingerprint(), before, 'no neighboring schema object changed');
  const objects = await inspect(async (client) => {
    const { rows } = await client.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('remote', 'audit', 'cm_identity') and c.relkind = 'r' order by 1`);
    return rows.map((row) => row.name);
  });
  const tables = [...boundEnrollment.matchAll(/CREATE TABLE IF NOT EXISTS (cme_\w+)/gu)]
    .map(match => 'remote.' + match[1]);
  assert.deepEqual(objects, ['audit.events', ...identityTables, ...tables, 'remote.status_replays', 'remote.step_up_jti', 'remote.v1_control_state'].sort());

  // An identical broken XPath on both sides of the restore diff used to
  // silently accept blank counts. Check both queries against known data.
  const db = new URL('../deploy/k8s/db/', import.meta.url);
  const cron = parse(readFileSync(new URL('base/pgbackup-cronjob.yaml', db), 'utf8'));
  const dump = cron.spec.jobTemplate.spec.template.spec.initContainers[0].args[0] as string;
  const restore = readFileSync(new URL('README.md', db), 'utf8');
  for (const script of [dump, restore]) {
    const sql = /(?:counts_sql\}|counts\.sql)" <<'SQL'\n([\s\S]+?)\nSQL/u.exec(script)?.[1];
    assert.ok(sql, 'expected the row count query');
    const counts = await inspect((client) => client.query({ text: sql, rowMode: 'array' }));
    assert.deepEqual(counts.rows, objects.map(name =>
      [name + (name === 'remote.v1_control_state' || name === 'remote.cme_schema_meta' ? '|1' : '|0')]));
  }
});

test('the migration passes unchanged next to the Pages schemas, each side refused on the other', { skip }, async () => {
  const pagesRoles = readFileSync(new URL('../deploy/k8s/copy/pages-roles.sql', import.meta.url), 'utf8');
  const schemas = ['artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox'];
  const [owner, runtime] = ['pages_migration_' + suffix, 'pages_runtime_' + suffix];
  await resetDatabase();
  await ensurePlatformRoles();
  await admin(async (client) => {
    for (const role of [owner, runtime]) {
      await client.query(`drop role if exists ${role}`);
      await client.query(`create role ${role} login password '${password}'`);
    }
  });
  try {
    // The grants of the reviewed file, with the names of this test.
    const grants = pagesRoles.match(/^(?:grant|alter default privileges) .+;$/gmu) ?? [];
    assert.equal(grants.length, 5);
    await inspect((client) => client.query(grants.join('\n').replaceAll('database remote', 'database ' + dbName)
      .replaceAll('pages_migration', owner).replaceAll('pages_runtime', runtime)));
    await asRole(owner, async (client) => {
      for (const schema of schemas) {
        await client.query(`create schema ${schema}; create table ${schema}.kept (id integer primary key); insert into ${schema}.kept values (7)`);
      }
    });
    const before = await neighborFingerprint();
    // Twice: the Job may be replayed.
    for (let run = 0; run < 2; run += 1) {
      await asMigration(async (client) => {
        for (const file of [boundStepUp, boundAudit, boundEnrollment, boundIdentity]) await client.query(file);
      });
    }
    assert.equal(await neighborFingerprint(), before, 'no Pages object changed');

    await asRole(runtime, async (client) => {
      for (const schema of schemas) assert.deepEqual((await client.query(`select id from ${schema}.kept`)).rows, [{ id: 7 }]);
    });
    for (const [roles, others, table] of [
      [[owner, runtime], ['remote', 'audit', 'cm_identity'], 'refused'],
      [[migration, app, writer], schemas, 'kept'],
    ] as const) {
      for (const role of roles) {
        await asRole(role, async (client) => {
          for (const schema of others) {
            await assert.rejects(client.query(`select * from ${schema}.${table}`), (error) => expectDenied(error, `${role} read ${schema}`));
            await assert.rejects(client.query(`create table ${schema}.${table}_new (id integer)`), (error) => expectDenied(error, `${role} create in ${schema}`));
          }
        });
      }
    }
  } finally {
    await resetDatabase();
    await admin((client) => client.query(`drop role ${owner}, ${runtime}`));
  }
});

test('the Job probes hold end to end on real connections as each runtime role', { skip }, async () => {
  await setup();

  // The corrected two-argument reconciler exists; the obsolete overload is
  // gone. Identity is tested by argument TYPE list via regprocedure, never by
  // the display text: regprocedure renders without the space after the comma
  // (bigint,text), so a display-text comparison can never match the spaced
  // type list. These are the same to_regprocedure predicates the Job script
  // itself uses.
  const overloads = await inspect(async (client) => {
    const { rows } = await client.query<{ two: string; one: string; total: string }>(
      `select
         (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'audit' and p.proname = 'reconcile_unmatched_intents'
            and p.oid = to_regprocedure('audit.reconcile_unmatched_intents(bigint, text)')) as two,
         (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'audit' and p.proname = 'reconcile_unmatched_intents'
            and p.oid = to_regprocedure('audit.reconcile_unmatched_intents(bigint)')) as one,
         (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'audit' and p.proname = 'reconcile_unmatched_intents') as total`);
    return rows[0];
  });
  assert.equal(overloads.two, '1', 'the corrected two-argument reconciler exists');
  assert.equal(overloads.one, '0', 'the obsolete one-argument overload is gone');
  assert.equal(overloads.total, '1', 'no other reconciler overload exists');

  // Effective EXECUTE privilege per role: the ACL is materialized (no default
  // PUBLIC grant left as a null proacl), PUBLIC holds no entry, and an
  // unrelated role (the writer) cannot execute either maintenance function.
  const leaks = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('audit', 'remote')
         and p.proname in ('reconcile_unmatched_intents', 'remote_purge_expired_stepup_jtis')
         and (p.proacl is null
           or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
           or has_function_privilege('${writer}', p.oid, 'EXECUTE'))`);
    return Number(rows[0].n);
  });
  assert.equal(leaks, 0, 'no effective EXECUTE for PUBLIC or an unrelated role on the maintenance functions');

  // The writer is INSERT-only and cannot execute either maintenance function.
  await asRole(writer, async (client) => {
    for (const [capability, statement] of [
      ['writer UPDATE', 'update audit.events set event = event'],
      ['writer DELETE', 'delete from audit.events'],
      ['writer TRUNCATE', 'truncate audit.events'],
      ['writer SELECT', 'select count(*) from audit.events'],
      ['writer purge', 'select remote.remote_purge_expired_stepup_jtis()'],
      ['writer reconcile', "select audit.reconcile_unmatched_intents(0, 'migration-probe')"],
    ] as const) {
      await assert.rejects(client.query(statement), (error) => expectDenied(error, capability));
    }
    await client.query("insert into audit.events (event, count, payload) values ('probe', 1, '{}'::jsonb)");
  });

  // The app role cannot delete the latch or the consumed proofs, can execute
  // the purge, and is refused by the barrier guard with its specific error.
  const reconciledBefore = await reconciledCount();
  await asRole(app, async (client) => {
    for (const [capability, statement] of [
      ['app control-state DELETE', 'delete from remote.v1_control_state'],
      ['app control-state TRUNCATE', 'truncate remote.v1_control_state'],
      ['app step-up JTI DELETE', 'delete from remote.step_up_jti'],
    ] as const) {
      await assert.rejects(client.query(statement), (error) => expectDenied(error, capability));
    }
    await client.query('select remote.remote_purge_expired_stepup_jtis()');
    for (const args of ["0, 'migration-probe'", "99, 'migration-probe'"]) {
      await assert.rejects(client.query(`select audit.reconcile_unmatched_intents(${args})`), (error: unknown) => {
        const failure = error as { code?: string; message?: string };
        assert.ok(failure instanceof Error);
        assert.notEqual(failure.code, '42501', 'the EXECUTE grant exists; the barrier guard refuses the call');
        assert.match(failure.message ?? '', /reconciliation caller rejected/u);
        return true;
      });
    }
  });
  assert.equal(await reconciledCount(), reconciledBefore,
    'the refused invocations inserted no reconciled outcome (a reused database keeps its earlier ones)');

  // Zero Pages objects: no public-schema table owned by a Remote/audit role.
  const pages = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from pg_tables t join pg_roles r on r.rolname = t.tableowner
       where t.schemaname = 'public' and r.rolname in ('${remoteOwner}', '${migration}', '${auditOwner}')`);
    return Number(rows[0].n);
  });
  assert.equal(pages, 0, 'a Remote/audit role owns a public-schema table');

  // No effective ownership for the audit owner: membership in the state owner
  // would carry UPDATE/DELETE/TRUNCATE through inheritance while staying
  // invisible to the direct-grant guards. The reconciler needs exactly SELECT
  // on the control row plus UPDATE on the one inert lock column
  // `reconcile_lock` (the FOR UPDATE row lock needs UPDATE on a column) and
  // nothing else anywhere: a table-level UPDATE is a leak.
  const violations = await inspect(async (client) => {
    const { rows } = await client.query<{ name: string; holds: boolean }>(
      `select * from (values
         ('member', pg_has_role('${auditOwner}', '${remoteOwner}', 'member')),
         ('select', not has_table_privilege('${auditOwner}', 'remote.v1_control_state', 'SELECT')),
         ('update-table', has_table_privilege('${auditOwner}', 'remote.v1_control_state', 'UPDATE')),
         ('update-lock', not has_column_privilege('${auditOwner}', 'remote.v1_control_state', 'reconcile_lock', 'UPDATE')),
         ('insert', has_table_privilege('${auditOwner}', 'remote.v1_control_state', 'INSERT')),
         ('delete', has_table_privilege('${auditOwner}', 'remote.v1_control_state', 'DELETE')),
         ('truncate', has_table_privilege('${auditOwner}', 'remote.v1_control_state', 'TRUNCATE')),
         ('jti-select', has_table_privilege('${auditOwner}', 'remote.step_up_jti', 'SELECT')),
         ('jti-insert', has_table_privilege('${auditOwner}', 'remote.step_up_jti', 'INSERT')),
         ('jti-update', has_table_privilege('${auditOwner}', 'remote.step_up_jti', 'UPDATE')),
         ('jti-delete', has_table_privilege('${auditOwner}', 'remote.step_up_jti', 'DELETE')),
         ('jti-truncate', has_table_privilege('${auditOwner}', 'remote.step_up_jti', 'TRUNCATE'))) checks(name, holds)
       where holds`);
    return rows.map((row) => row.name);
  });
  assert.deepEqual(violations, [], 'the audit owner holds only SELECT on the control row plus the column UPDATE on reconcile_lock');

  // r5 M10: the column list is read from information_schema at run time —
  // never hard-coded — and NO UPDATE may exist on any other column.
  const columnUpdates = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from information_schema.columns c
       where c.table_schema = 'remote' and c.table_name = 'v1_control_state'
         and c.column_name <> 'reconcile_lock'
         and has_column_privilege('${auditOwner}', 'remote.v1_control_state', c.column_name, 'UPDATE')`);
    return Number(rows[0].n);
  });
  assert.equal(columnUpdates, 0, 'the audit owner holds NO UPDATE on any column outside reconcile_lock');

  // The state owner still owns both state tables: the matrix above is only
  // meaningful if ownership itself did not move.
  const misowned = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'remote' and c.relname in ('step_up_jti', 'v1_control_state')
         and pg_get_userbyid(c.relowner) <> '${remoteOwner}'`);
    return Number(rows[0].n);
  });
  assert.equal(misowned, 0, 'a state table is not owned by the state owner');
});

test('the neighbor fingerprint is sensitive to definition-level changes', { skip }, async () => {
  await setup();
  const fingerprintSql = extractFingerprintSql();
  const fingerprint = () => inspect(async (client) => {
    const { rows } = await client.query<Record<string, string>>(fingerprintSql);
    const [fp] = Object.values(rows[0]);
    return fp;
  });
  const before = await fingerprint();
  await inspect(async (client) => {
    await client.query(`alter table ${neighborSchema}.t add column extra text`);
  });
  const afterColumn = await fingerprint();
  assert.notEqual(afterColumn, before, 'a neighbor column change flips the fingerprint');
  await inspect(async (client) => {
    await client.query(`create or replace function ${neighborSchema}.f() returns integer language sql immutable as $$ select 2 $$`);
  });
  const afterBody = await fingerprint();
  assert.notEqual(afterBody, afterColumn, 'a neighbor routine change flips the fingerprint');
  await inspect(async (client) => {
    await client.query(`grant select on ${neighborSchema}.t to ${writer}`);
  });
  const afterGrant = await fingerprint();
  assert.notEqual(afterGrant, afterBody, 'a neighbor grant change flips the fingerprint');
});

test('positive control: a valid caller after the barrier inserts only uncertain outcomes', { skip }, async () => {
  await setup();
  await inspect(async (client) => {
    // The current generation claims the control row and the watermark covers
    // generation 4: the barrier guard now passes for this caller only.
    await client.query(
      `update remote.v1_control_state
       set broker_generation = 5, boot_id = 'probe-boot', run_state = 'running',
           fenced_through_generation = 4
       where singleton_id = true`);
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id) values
         ('term.in', 1, '{"opId":"op-orphan"}'::jsonb, 'op-orphan', 'intent', 4, 'old-boot'),
         ('term.in', 1, '{"opId":"op-answered"}'::jsonb, 'op-answered', 'intent', 4, 'old-boot'),
         ('term.out', 1, '{"opId":"op-answered"}'::jsonb, 'op-answered', 'outcome', 4, 'old-boot')`);
  });

  const reconciled = await asRole(app, async (client) => {
    const { rows } = await client.query<{ n: string }>(
      "select audit.reconcile_unmatched_intents(5, 'probe-boot')::text as n");
    return Number(rows[0].n);
  });
  assert.equal(reconciled, 1, 'exactly the orphan intent of the fenced generation is reconciled');

  const outcomes = await inspect(async (client) => {
    const { rows } = await client.query<{ op_id: string; outcome: string | null; reason: string | null }>(
      `select op_id, payload->>'outcome' as outcome, payload->>'reason' as reason
       from audit.events where phase = 'outcome' and op_id is not null order by op_id`);
    return rows;
  });
  assert.deepEqual(outcomes, [
    { op_id: 'op-answered', outcome: null, reason: null },
    { op_id: 'op-orphan', outcome: 'uncertain', reason: 'reconciled-no-outcome' },
  ]);

  // Idempotent: a second run inserts nothing; a mismatched generation is refused.
  const again = await asRole(app, async (client) => {
    const { rows } = await client.query<{ n: string }>(
      "select audit.reconcile_unmatched_intents(5, 'probe-boot')::text as n");
    return Number(rows[0].n);
  });
  assert.equal(again, 0);
  await asRole(app, async (client) => {
    await assert.rejects(client.query("select audit.reconcile_unmatched_intents(4, 'probe-boot')"), (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.ok(failure instanceof Error);
      assert.match(failure.message ?? '', /reconciliation caller rejected/u);
      return true;
    });
  });
  assert.equal(await reconciledCount(), 1);
});
test('signed enrollment through the Remote listener, site login and trunk', { skip }, async t => {
  await setup();
  await inspect(client => exerciseEnrollment(t, client, { app: url(app), writer: url(writer) }));
});

test('the application role verifies a workspace from cm_identity and writes nothing there', { skip }, async (t) => {
  await setup();
  const member = { tenantId: 'sentropic', userId: 'owner-1', workspaceId: 'ws-1' };
  // The migration login inherits the owner: it is the identity an operator loads with.
  await asMigration((client) => seedWorkspace(client, { ...member, name: 'Core API' }));

  const authority = createWorkspaceAuthority({ connectionString: url(app) });
  t.after(() => authority.close());
  assert.equal(await authority.schemaCompatible(), true);
  assert.deepEqual(await authority.verify(member), { workspaceId: 'ws-1', name: 'Core API' });
  for (const change of [{ userId: 'owner-2' }, { tenantId: 'other' }, { workspaceId: 'ws-2' }]) {
    assert.equal(await authority.verify({ ...member, ...change }), null, JSON.stringify(change));
  }
  await asMigration((client) => client.query("update cm_identity.cm_tenants set status = 'suspended'"));
  assert.equal(await authority.verify(member), null, 'a suspended tenant is refused at the next call');

  await asRole(app, async (client) => {
    for (const table of identityTables) {
      for (const statement of [`insert into ${table} default values`, `delete from ${table}`, `truncate ${table}`,
        `alter table ${table} add column extra text`]) {
        await assert.rejects(client.query(statement), (error) => expectDenied(error, statement));
      }
    }
    await assert.rejects(client.query("update cm_identity.cm_workspace_members set role = 'admin'"),
      (error) => expectDenied(error, 'app membership UPDATE'));
    await assert.rejects(client.query('create table cm_identity.extra (id text)'),
      (error) => expectDenied(error, 'app schema CREATE'));
  });
  for (const table of identityTables) {
    await asRole(writer, (client) => assert.rejects(client.query(`select * from ${table}`), (error) => expectDenied(error, 'writer SELECT')));
  }

  // The probe holds only while the role can read every column.
  await asMigration((client) => client.query(`revoke select on cm_identity.cm_workspace_members from ${app}`));
  assert.equal(await authority.schemaCompatible(), false);
  assert.equal(await authority.verify(member), null);
});

test('the identity migration replays and refuses a leaked grant or another table shape', { skip }, async () => {
  await setup();
  await asMigration((client) => seedWorkspace(client, { tenantId: 'sentropic', userId: 'owner-1', workspaceId: 'ws-1', name: 'Core API' }));
  await asMigration((client) => client.query(boundIdentity));
  const kept = await inspect((client) => client.query('select workspace_id from cm_identity.cm_workspaces'));
  assert.deepEqual(kept.rows, [{ workspace_id: 'ws-1' }], 'a replay keeps the loaded rows');

  await asMigration((client) => client.query(`grant select on cm_identity.cm_workspaces to ${writer}`));
  await assert.rejects(asMigration((client) => client.query(boundIdentity)), /unexpected privilege SELECT on cm_workspaces/u);
  await asMigration((client) => client.query(`revoke select on cm_identity.cm_workspaces from ${writer}`));
  await asMigration((client) => client.query('alter table cm_identity.cm_workspaces add column name text'));
  await assert.rejects(asMigration((client) => client.query(boundIdentity)), /unexpected cm_identity table shape/u);
  await asMigration((client) => client.query('alter table cm_identity.cm_workspaces drop column name'));

  for (const [change, undo, refusal] of [
    ['alter table cm_identity.cm_workspaces drop constraint cm_workspaces_pkey',
      'alter table cm_identity.cm_workspaces add primary key (workspace_id)', /missing cm_identity key/u],
    ['alter table cm_identity.cm_tenants drop constraint cm_tenants_slug_key',
      'alter table cm_identity.cm_tenants add unique (slug)', /missing cm_identity key/u],
    [`drop index cm_identity.cm_workspaces_repo_uidx;
      create index cm_workspaces_repo_uidx on cm_identity.cm_workspaces (repo_identity)`,
      'drop index cm_identity.cm_workspaces_repo_uidx', /missing cm_identity key/u],
    ['alter table cm_identity.cm_workspaces alter aliases drop default',
      "alter table cm_identity.cm_workspaces alter aliases set default '[]'", /unexpected default/u],
  ] as const) {
    await asMigration((client) => client.query(change));
    await assert.rejects(asMigration((client) => client.query(boundIdentity)), refusal, change);
    await asMigration((client) => client.query(undo));
    await asMigration((client) => client.query(boundIdentity));
  }
});

for (const member of [false, true]) {
  test(`a live runtime ${member ? 'shows' : 'hides'} the sessions of a workspace the owner ${member ? 'belongs to' : 'does not belong to'}`, { skip }, async (t) => {
    await setup();
    const live = await liveRuntime(t, {}, { app: url(app), writer: url(writer) });
    const { tenantId, ownerUserId: userId } = live.config;
    await asMigration((client) => seedWorkspace(client,
      { tenantId, userId: member ? userId : 'someone-else', workspaceId: 'ws-live', name: 'Live Workspace' }));
    await workstation(t, live, ['s1']);
    if (member) await tab(t, live, 's1');
    else await assert.rejects(tab(t, live, 's1'), /not-available/u);

    const startup = async () => (await fetch(`http://127.0.0.1:${live.healthPort}/startupz`)).status;
    assert.equal(await startup(), 200);
    await asMigration((client) => client.query('drop table cm_identity.cm_workspace_members'));
    assert.equal(await startup(), 200, 'the emergency listener survives a missing identity table');
    assert.equal((await (await health(live, 'healthz/control')).json()).pg, false);
  });
}

for (const [label, change, workspace] of [
  ['shows a session that names no workspace', undefined, {}],
  ['hides it when another user owns the personal workspace', "update remote.cme_workspaces set user_id = 'someone-else'", {}],
  ['hides it when the personal workspace is missing', 'delete from remote.cme_workspaces', {}],
  ['hides it when the enrolment has another scope', "update remote.cme_enrolments set workspace_scope = 'team'", {}],
  ['hides a session with an empty workspace id', undefined, { workspaceId: '' }],
  ['hides a session that names the personal workspace itself', undefined, { workspaceId: 'personal:owner' }],
] as const) {
  test('a live runtime ' + label, { skip }, async (t) => {
    await setup();
    const live = await liveRuntime(t, {}, { app: url(app), writer: url(writer) });
    if (change) assert.ok((await inspect((client) => client.query(change))).rowCount! > 0, 'the change applies');
    await workstation(t, live, ['s1'], 'state.active', workspace);
    if (label.startsWith('shows')) await tab(t, live, 's1');
    else await assert.rejects(tab(t, live, 's1'), /not-available/u);
  });
}
