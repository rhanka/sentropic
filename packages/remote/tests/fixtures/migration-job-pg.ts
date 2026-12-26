import { seedWorkspace } from './identity-pg.ts';
import { tab, workstation } from './live/peers.ts';
import { liveRuntime, siteKeys } from './live/runtime.ts';
import { Clock } from './broker/scenario.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { systemClock, type BrowserFrame, type BrowserRecord } from '../../src/broker/protocol.ts';
import type { LiveRuntime } from './live/runtime.ts';
import { brokerHeartbeatSql, type BrokerGenerationPool } from '../../src/server/broker-generation.ts';
import type { PgControlStateStore } from '../../src/server/control-state-store.ts';
import { WebSocket } from 'ws';
import { on, once } from 'node:events';
import pg from 'pg';

const superuserUrl = process.env.DATABASE_URL;
export const skip = superuserUrl ? false : 'needs DATABASE_URL (run make test-remote-db)';
const sqlDir = new URL('../../deploy/sql/', import.meta.url);
const stepUpSchema = readFileSync(new URL('step-up-schema.sql', sqlDir), 'utf8');
const auditSchema = readFileSync(new URL('audit-schema.sql', sqlDir), 'utf8');
export const password = 'migration-job-probe';
export const orderId = 'c29tZXJhbmRvbW9yZGVyaQ';

export const health = async (live: LiveRuntime, path: string) =>
  fetch(`http://127.0.0.1:${live.healthPort}/${path}`);

export async function eventually(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, message);
    await sleep(100);
  }
}

export async function blockedBackend(actor: pg.Client, previous = 0) {
  let pid = 0;
  await eventually(async () => {
    await actor.query('select pg_stat_clear_snapshot()');
    // A discarded attempt or forgetLink can hold the tuple lock ahead of the heartbeat.
    const result = await actor.query(`select a.pid from pg_stat_activity a
      where a.query = $1 and a.pid <> $2 and exists (
        select from unnest(pg_blocking_pids(a.pid)) as b(pid)
        where b.pid in (pg_backend_pid(), $2) or pg_backend_pid() = any(pg_blocking_pids(b.pid))
      )`, [brokerHeartbeatSql, previous]);
    pid = result.rows[0]?.pid;
    return !!pid;
  }, 'the heartbeat must reach PostgreSQL and wait on the other actor');
  return pid;
}

export async function take(t: TestContext, live: LiveRuntime) {
  const phone = await tab(t, live, 's1');
  const challenge = await phone.startCeremony();
  assert.equal((await live.request(live.provider.approve(challenge.location, Date.now()))).status, 303);
  const grant = await phone.retry(challenge.id);
  assert.equal(grant.state, 'granted');
  let sequence = 0;
  return () => phone.type(Number(grant.epoch), ++sequence);
}

export async function observingPage(t: TestContext, live: LiveRuntime) {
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

export async function recoveryPage(t: TestContext, live: LiveRuntime, op: 'reactivate') {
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
      // Buffer frames before sending: a state update and the reply can arrive together.
      const messages = on(socket, 'message', { signal: AbortSignal.timeout(5_000), close: ['close'] });
      socket.send(JSON.stringify({ v: 1, s: 1, t: 'ctl.recover', ch: 0, op }));
      let lastFrame = '(none)';
      try {
        for await (const [data] of messages) {
          lastFrame = String(data);
          const challenge = JSON.parse(lastFrame);
          if (challenge.t === 'conn.state' || challenge.t === 'term.ctl.state') continue;
          assert.equal(challenge.t, 'ctl.recover.state', lastFrame);
          assert.equal(challenge.ch, 0, lastFrame);
          assert.equal(challenge.op, op, lastFrame);
          assert.equal(challenge.state, 'step-up-required', lastFrame);
          return challenge;
        }
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
        assert.fail(`Timed out waiting for ctl.recover.state. Last frame: ${lastFrame}`);
      }
      assert.fail(`Socket closed before ctl.recover.state. Last frame: ${lastFrame}`);
    },
  };
}

export async function recover(t: TestContext, live: LiveRuntime, op: 'reactivate', beat?: () => Promise<void>) {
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

const fixtureDatabases = { mjp: 'remote_migration_job_pg', mjh: 'remote_migration_heartbeat_pg', mjl: 'remote_migration_linkquery_pg' } as const;

export function migrationJobFixture(suffix: keyof typeof fixtureDatabases) {
  const dbName = fixtureDatabases[suffix];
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

  // Roles are cluster-wide, so each file drops only its own names.
  async function dropDatabase(client: pg.Client) {
    await client.query(`drop database if exists ${dbName} with (force)`);
    for (const role of [writer, app, auditOwner, remoteOwner, migration]) {
      await client.query(`drop role if exists ${role}`);
    }
  }

  async function teardown(): Promise<void> {
    if (superuserUrl) await admin(dropDatabase);
  }

  async function resetDatabase(): Promise<void> {
    await admin(async client => {
      await dropDatabase(client);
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
    previousCookie?: string, controlStateStore?: PgControlStateStore) {
    const clock = new Clock();
    let bootOffset = 0;
    let suspended = 0;
    // The Linux monotonic clock excludes sleep. BOOTTIME and UTC include it.
    Object.assign(clock, { monotonicMs: () => clock.now() - suspended });
    const live = await liveRuntime(t, { REMOTE_UI_DIST_DIR: 'src/ui/shell' }, { app: url(app), writer: url(writer) }, {
      clock, brokerGeneration: undefined, brokerGenerationPool, controlStateStore,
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

  async function blockHeartbeat(clock: Clock, during: (actor: pg.Client, pid: number) => Promise<void>, forgetLinkFirst = false) {
    await asRole(app, async actor => {
      await actor.query('begin');
      await actor.query('select * from remote.v1_control_state for update');
      let forgetLinkPid = 0;
      if (forgetLinkFirst) {
        // Fire the watchdog, then hold the heartbeat timer until the trunk's UPDATE is queued.
        clock.advance(1_500);
        await eventually(async () => {
          await actor.query('select pg_stat_clear_snapshot()');
          const result = await actor.query(`select pid from pg_stat_activity
            where starts_with(query, 'update remote.v1_control_state set linked_keys = linked_keys - ')
              and pg_backend_pid() = any(pg_blocking_pids(pid))`);
          forgetLinkPid = result.rows[0]?.pid;
          return !!forgetLinkPid;
        }, 'forgetLink must wait on the actor before the heartbeat fires');
        clock.advance(500);
      } else clock.advance(2_000);
      const pid = await blockedBackend(actor);
      if (forgetLinkFirst) {
        const result = await actor.query('select pg_blocking_pids($1) as blockers', [pid]);
        assert.deepEqual(result.rows[0].blockers, [forgetLinkPid], 'the heartbeat must queue behind forgetLink');
      }
      await during(actor, pid);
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

  return {
    admin, app, asMigration, asRole, auditOwner, blockHeartbeat, boundAudit, boundEnrollment, boundIdentity,
    boundStepUp, connect, controlledSite, dbName, ensurePlatformRoles, identityTables, inspect, migration, neighborSchema,
    remoteOwner, resetDatabase, seedNeighbor, setup, silence, site, suffix, teardown, timedSite, url, writer,
  };
}
