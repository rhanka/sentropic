import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { PgControlStateStore } from '../src/server/control-state-store.ts';
import { PgStepUpJtiStore, stepUpJtiPruneSql } from '../src/server/step-up.ts';
import {
  createWitnessDatabase,
  dropWitnessDatabase,
  skip,
  type WitnessDatabase,
} from './fixtures/pg-database.ts';

/**
 * Live PostgreSQL 17 witness for `remote.step_up_jti` and `remote.v1_control_state`
 * (Review #8 / SAT-01 / SAT-07 / SAT-09). Runs under `make test-remote-db`.
 *
 * The file owns a private database and the roles `remote_app` / `remote_owner` /
 * `remote_audit_writer` are created here under a per-database suffix, so this
 * file and `audit-pg.test.ts` can run concurrently. The DDL is parameterized
 * with those names; nothing else about it changes.
 */
const schemaUrl = new URL('../deploy/sql/step-up-schema.sql', import.meta.url);
const schema = readFileSync(schemaUrl, 'utf8');

/** Owner role suffix: the schema owner never logs in. */
const ownerSuffix = 'owner';
/** Application role suffix: full least-privilege grants. */
const appSuffix = 'app';
/** Audit writer suffix: zero privileges on schema `remote`. */
const writerSuffix = 'audit_w'

let witness: WitnessDatabase;
let owner: string;
let app: string;
let writer: string;
/** The reviewed DDL with the cluster role names of this file. */
let ddl: string;

/**
 * The identity/least-privilege DDL of `deploy/sql/step-up-schema.sql`, with the
 * production role names substituted for this file's. The check reads the
 * statements, not the comments: prose may name a production role, a statement
 * may not, or the file would silently touch a shared cluster.
 */
function bindRoles(source: string): string {
  const bound = source
    .replaceAll("'remote_owner'", `'${owner}'`)
    .replaceAll('remote_owner', owner)
    .replaceAll('remote_app', app)
    .replaceAll('remote_audit_writer', writer);
  // Each production name must appear only as part of its bound identifier:
  // whole identifiers are compared, not substrings.
  const statements = bound
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  const production = new Set(['remote_owner', 'remote_app', 'remote_audit_writer']);
  for (const identifier of statements.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    assert.ok(!production.has(identifier),
      `the DDL still names ${identifier} after binding this file's roles`);
  }
  return bound;
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  assert.equal(failure.code, '42501', `${capability} failed with ${failure.code}: ${failure.message}`);
  return true;
}

const loginRoles = (): string[] => [app, writer];

async function resetSchema(): Promise<void> {
  await witness.inspect(async (admin) => {
    for (const role of [owner, ...loginRoles()]) await witness.ensureLoginRole(role);
    await admin.query('drop schema if exists remote cascade');
    await admin.query(ddl);
  });
}

before(async () => {
  if (skip) return;
  witness = await createWitnessDatabase('remote_stepup');
  owner = witness.role(ownerSuffix);
  app = witness.role(appSuffix);
  writer = witness.role(writerSuffix);
  ddl = bindRoles(schema);
});

after(async () => {
  if (skip) return;
  await dropWitnessDatabase(witness);
});

test('should ship idempotent step-up and control-state DDL with least-privilege remote_app grants', () => {
  assert.match(schema, /create table if not exists remote\.step_up_jti/i);
  assert.match(schema, /jti uuid primary key/i);
  assert.match(schema, /if to_regclass\('remote\.v1_control_state'\) is null then\s+create table remote\.v1_control_state/i);
  assert.match(schema, /insert into remote\.v1_control_state \(singleton_id\) values \(true\);\s+end if;/i);
  assert.match(schema, /revoke all on schema remote from public/i);
  // §3.5 D4: no table-level DELETE, so the purge function is the only deletion
  // path; §4.3.8 drops the old single-enum columns.
  assert.match(schema, /grant select, insert on remote\.step_up_jti to remote_app/i);
  assert.doesNotMatch(schema, /grant[^;]*delete[^;]*on remote\.step_up_jti[^;]*to/i);
  assert.match(schema, /grant select, update on remote\.v1_control_state to remote_app/i);
  assert.match(schema, /revoke insert, delete on remote\.v1_control_state from remote_app/i);
  assert.match(schema, /fenced_through_generation bigint not null default 0/i);
  // The DDL is role-agnostic: every cluster role it names is guarded, so it
  // applies on a cluster where only some of them exist. See the live witness.
  assert.match(schema, /to remote_owner;/);
});

test('should detect missing remote.step_up_jti schema before migration and pass after migration', { skip }, async () => {
  await witness.inspect(async (admin) => {
    await admin.query('drop schema if exists remote cascade');
    for (const role of [owner, ...loginRoles()]) await witness.ensureLoginRole(role);
  });

  const store = new PgStepUpJtiStore({ connectionString: witness.urlFor(app) });
  const controlStore = new PgControlStateStore({ connectionString: witness.urlFor(app) });
  try {
    assert.equal(await store.schemaCompatible(), false);
    assert.equal(await controlStore.schemaCompatible(), false);

    await resetSchema();
    assert.equal(await store.schemaCompatible(), true);
  } finally {
    await store.close();
    await controlStore.close();
  }
});

test('should enforce atomic single-use JTI consumption across 2 concurrent PostgreSQL consumers (SAT-01)', { skip }, async () => {
  await resetSchema();
  const appUrl = witness.urlFor(app);
  const consumerA = new PgStepUpJtiStore({ connectionString: appUrl });
  const consumerB = new PgStepUpJtiStore({ connectionString: appUrl });
  const jti = '11111111-2222-4333-8444-555555555555';
  const now = Date.now();
  const expiresAtMs = now + 300_000;
  try {
    const results = await Promise.all([
      consumerA.consumeOnce(jti, expiresAtMs, {
        siteSessionId: 'sess-1',
        userId: 'owner-1',
        purpose: 'operate-acquire',
        targetId: 'remote-preprod:conn_a:chal_1',
        binding: { kind: 'connection', value: 'conn_a' },
        consumedAtMs: now,
        expiresAtMs,
      }),
      consumerB.consumeOnce(jti, expiresAtMs, {
        siteSessionId: 'sess-1',
        userId: 'owner-1',
        purpose: 'operate-acquire',
        targetId: 'remote-preprod:conn_a:chal_1',
        binding: { kind: 'connection', value: 'conn_a' },
        consumedAtMs: now,
        expiresAtMs,
      }),
    ]);
    assert.equal(results.filter((ok) => ok).length, 1, 'exactly one concurrent consumer must win');
    assert.equal(results.filter((ok) => !ok).length, 1, 'the racing consumer must lose');

    // Replay after commit is rejected.
    assert.equal(await consumerA.consumeOnce(jti, expiresAtMs), false);

    // The application role holds no table-level DELETE (§3.5 D4), so pruning is
    // the restricted purge function, not a table DELETE.
    const expiredJti = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    assert.equal(await consumerA.consumeOnce(expiredJti, now - 1_000), true);
    assert.equal(stepUpJtiPruneSql, 'select remote.remote_purge_expired_stepup_jtis()',
      'pruning calls the restricted SECURITY DEFINER function');
    assert.doesNotMatch(stepUpJtiPruneSql, /\bdelete\b/iu, 'pruning issues no table DELETE');
    // The function is executed by remote_app, and only rows past its one-hour
    // retention window go: a recently expired proof explains a refusal and stays.
    const expiredLongAgo = Date.now() - 2 * 60 * 60_000;
    const staleJti = 'cccccccc-dddd-4eee-8fff-000000000000';
    assert.equal(await consumerA.consumeOnce(staleJti, expiredLongAgo, {
      siteSessionId: 'sess-1',
      userId: 'owner-1',
      purpose: 'operate-acquire',
      targetId: 'remote-preprod:conn_a:chal_2',
      binding: { kind: 'connection', value: 'conn_a' },
      consumedAtMs: expiredLongAgo,
      expiresAtMs: expiredLongAgo,
    }), true);
    assert.equal(await consumerB.pruneExpired(), 1, 'exactly the row past retention is purged');
    assert.equal(await consumerB.pruneExpired(), 0, 'the purge is idempotent');
    const remaining = await witness.inspect(async (client) => client.query<{ jti: string }>(
      'select jti::text from remote.step_up_jti order by jti'));
    // `order by jti` puts the digit-leading uuid first ('1' < 'a' in both the
    // SQL collation and the JS default sort).
    assert.deepEqual(remaining.rows.map((row) => row.jti), [jti, expiredJti],
      'the recently expired row and the consumed row remain; the stale row is gone');
    // A direct table DELETE is refused: the purge function is the only path.
    const appClient = new pg.Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      await assert.rejects(
        () => appClient.query(`delete from remote.step_up_jti where jti = '${jti}'`),
        (err) => expectDenied(err, 'remote_app DELETE step_up_jti'),
      );
    } finally {
      await appClient.end();
    }
    assert.equal(await consumerA.consumeOnce(jti, expiresAtMs), false, 'non-expired jti remains consumed');
  } finally {
    await consumerA.close();
    await consumerB.close();
  }
});

test('should enforce least-privilege grants and persist control-state latches across restarts', { skip }, async () => {
  await resetSchema();
  const appClient = new pg.Client({ connectionString: witness.urlFor(app) });
  const writerClient = new pg.Client({ connectionString: witness.urlFor(writer) });
  await appClient.connect();
  await writerClient.connect();
  try {
    // remote_app cannot UPDATE/DELETE step_up_jti or DELETE v1_control_state.
    await assert.rejects(
      () => appClient.query('update remote.step_up_jti set expires_at = now()'),
      (err) => expectDenied(err, 'remote_app UPDATE step_up_jti'),
    );
    await assert.rejects(
      () => appClient.query('delete from remote.v1_control_state'),
      (err) => expectDenied(err, 'remote_app DELETE v1_control_state'),
    );
    // remote_audit_writer has zero privileges on schema remote.
    await assert.rejects(
      () => writerClient.query('select * from remote.step_up_jti'),
      (err) => expectDenied(err, 'remote_audit_writer SELECT step_up_jti'),
    );
    await assert.rejects(
      () => writerClient.query('select * from remote.v1_control_state'),
      (err) => expectDenied(err, 'remote_audit_writer SELECT v1_control_state'),
    );
  } finally {
    await appClient.end();
    await writerClient.end();
  }

  // Durable latches survive a simulated pod restart. The r3 store shape
  // (`killed` / `quarantined` columns, §4.3.8) is not wired into the r2 store
  // yet, so this witness writes the documented statement shapes directly.
  const kill = 'update remote.v1_control_state set killed = true, ' +
    "revoked_node_fingerprints = array(select distinct unnest(revoked_node_fingerprints || '{}'::text[]) order by 1), " +
    'state_generation = state_generation + 1, updated_at = now() where singleton_id = true';
  const asAppQuery = async <Row extends pg.QueryResultRow>(statement: string): Promise<pg.QueryResult<Row>> => {
    const client = new pg.Client({ connectionString: witness.urlFor(app) });
    await client.connect();
    try {
      return await client.query<Row>(statement);
    } finally {
      await client.end();
    }
  };
  const persist = (statement: string): Promise<pg.QueryResult> => asAppQuery(statement);
  const read = async (): Promise<{
    killed: boolean; quarantined: boolean; recovery_required: boolean; revoked: string[]; generation: string;
  }> => {
    const { rows } = await asAppQuery<{
      killed: boolean; quarantined: boolean; recovery_required: boolean;
      revoked_node_fingerprints: string[]; state_generation: string;
    }>(
      'select killed, quarantined, recovery_required, revoked_node_fingerprints, ' +
      'state_generation::text as state_generation from remote.v1_control_state where singleton_id = true',
    );
    return {
      killed: rows[0].killed,
      quarantined: rows[0].quarantined,
      recovery_required: rows[0].recovery_required,
      revoked: rows[0].revoked_node_fingerprints,
      generation: rows[0].state_generation,
    };
  };

  assert.deepEqual(await read(), {
    killed: false, quarantined: false, recovery_required: false, revoked: [], generation: '0',
  });

  await persist('update remote.v1_control_state set revoked_node_fingerprints = ' +
    "array(select distinct unnest(revoked_node_fingerprints || '{fp-key-1}'::text[]) order by 1), " +
    'state_generation = state_generation + 1');
  await persist(kill);
  const killed = await read();
  assert.equal(killed.killed, true, 'the kill latch is durable');
  assert.equal(killed.generation, '2', 'every restrictive transition increments the generation');

  // A permissive transition is a compare-and-swap on the captured generation.
  await persist("update remote.v1_control_state set killed = false, state_generation = state_generation + 1 " +
    "where state_generation = '2'::bigint and killed = true");
  const reactivated = await read();
  assert.equal(reactivated.killed, false);
  assert.equal(reactivated.generation, '3');

  // A stale generation matches no row: a recovery cannot overwrite a later kill.
  const stale = await asAppQuery(
    "update remote.v1_control_state set killed = false, state_generation = state_generation + 1 " +
      'where state_generation = 0 and killed = true',
  );
  assert.equal(stale.rowCount, 0, 'a stale state_generation must match no row');

  // A revoked fingerprint is never removed by any statement this file ships.
  assert.deepEqual((await read()).revoked, ['fp-key-1'],
    'the revoked fingerprint survives every later transition');
});
