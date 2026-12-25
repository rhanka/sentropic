import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { createAuditReconciler } from '../src/audit/reconciler.ts';
import { brokerCleanStopSql, brokerHeartbeatSql, brokerReleaseSql } from '../src/server/broker-generation.ts';
import {
  createWitnessDatabase,
  dropWitnessDatabase,
  password,
  skip,
  uniqueRole,
  type WitnessDatabase,
} from './fixtures/pg-database.ts';

/**
 * Live PostgreSQL 17 witness for the r3 control-state, step-up purge and audit
 * reconciliation surface (MONDAY §4.3.5 / §4.3.8 / §4.3.9, SAT-13 / SAT-16 /
 * SAT-17). Runs under `make test-remote-db`.
 *
 * The file owns a private database and binds every cluster role the reviewed
 * DDL names — the two login roles and both NOLOGIN owners — under a
 * per-database suffix, so it shares no role with `audit-pg.test.ts` or
 * `step-up-pg.test.ts`. The reviewed DDL of both schema files is applied with
 * those names bound; nothing else changes.
 */
const stepUpSchemaUrl = new URL('../deploy/sql/step-up-schema.sql', import.meta.url);
const auditSchemaUrl = new URL('../deploy/sql/audit-schema.sql', import.meta.url);
const stepUpSchema = readFileSync(stepUpSchemaUrl, 'utf8');
const auditSchema = readFileSync(auditSchemaUrl, 'utf8');

/** Application role suffix: `remote_app`, the login the broker uses. */
const appSuffix = 'app';
/** Audit writer suffix: `remote_audit_writer`, INSERT-only. */
const writerSuffix = 'audit_w';
/** Schema owner suffix: `remote_owner`, NOLOGIN. */
const ownerSuffix = 'owner';
/** Audit schema owner suffix: `audit_owner`, NOLOGIN. */
const auditOwnerSuffix = 'audit_own';

let witness: WitnessDatabase;
let owner: string;
let auditOwner: string;
let app: string;
let writer: string;
/** The two reviewed DDL files with this file's cluster role names. */
let stepUpDdl: string;
let auditDdl: string;

/**
 * Substitutes this file's role names for the production ones: prose may name
 * a production role, a statement may not, or the file would silently touch a
 * shared cluster role. All four roles the DDL names are bound — the two login
 * roles and both NOLOGIN owners — so every statement below uses the bound
 * variables, never a hardcoded production name. The schema names stay
 * literal.
 */
function bindRoles(source: string): string {
  const bound = source
    .replaceAll('remote_audit_writer', writer)
    .replaceAll('remote_app', app)
    .replaceAll('audit_owner', auditOwner)
    .replaceAll('remote_owner', owner);
  const statements = bound
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  const production = new Set(['remote_app', 'remote_audit_writer', 'audit_owner', 'remote_owner']);
  for (const identifier of statements.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    assert.ok(!production.has(identifier),
      `the DDL still names ${identifier} after binding this file's roles`);
  }
  return bound;
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  // 42501 is insufficient_privilege. Any other code means the statement failed
  // for an unrelated reason, which would not witness a denial.
  assert.equal(failure.code, '42501', `${capability} failed with ${failure.code}: ${failure.message}`);
  return true;
}

/** Applies both reviewed files, as the owner-applying migration role would. */
async function applySchema(): Promise<void> {
  await witness.inspect(async (client) => {
    await client.query(auditDdl);
    await client.query(stepUpDdl);
  });
}

/**
 * Empties both schemas and replays the DDL from scratch. The schemas live in
 * this file's own database, so dropping them never reaches the cluster's shared
 * objects or another file's database; the roles are cluster objects and survive,
 * and the replay re-grants them, which is the idempotency property being proven
 * anyway. Every test starts from the seeded singleton row and empty tables, so
 * row counts below are exact.
 */
async function resetSchema(): Promise<void> {
  await witness.inspect(async (client) => {
    await client.query('drop schema if exists audit cascade');
    await client.query('drop schema if exists remote cascade');
  });
  await applySchema();
}

/** Runs `run` as `role` on a fresh connection, closed afterwards. */
async function asRole<T>(role: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: witness.urlFor(role) });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** Runs `run` as the superuser on this file's database, closed afterwards. */
async function inspect<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  return witness.inspect(run);
}

interface ColumnRow {
  readonly column_name: string;
  readonly data_type: string;
  readonly is_nullable: string;
  readonly column_default: string | null;
}

async function columns(table: string): Promise<Map<string, ColumnRow>> {
  const rows = await inspect(async (client) => {
    const { rows } = await client.query<ColumnRow>(
      `select column_name, data_type, is_nullable, column_default
       from information_schema.columns
       where table_schema = 'remote' and table_name = $1
       order by ordinal_position`,
      [table],
    );
    return rows;
  });
  return new Map(rows.map((row) => [row.column_name, row]));
}

before(async () => {
  if (skip) return;
  witness = await createWitnessDatabase('remote_ctl');
  owner = witness.role(ownerSuffix);
  auditOwner = witness.role(auditOwnerSuffix);
  app = witness.role(appSuffix);
  writer = witness.role(writerSuffix);
  // All four roles the DDL names are bound to this file's cluster names.
  stepUpDdl = bindRoles(stepUpSchema);
  auditDdl = bindRoles(auditSchema);
});

after(async () => {
  if (skip) return;
  await dropWitnessDatabase(witness);
});

test('the reviewed DDL applies on an empty database and replays twice', { skip }, async () => {
  // The login roles exist first on purpose: the DDL also has to work before they
  // do, which the guarded blocks of both files guarantee and the next test proves.
  await inspect(async (client) => {
    await client.query('drop schema if exists audit cascade');
    await client.query('drop schema if exists remote cascade');
  });
  await witness.ensureLoginRole(writer);
  await witness.ensureLoginRole(app);
  await applySchema();
  await applySchema();

  const shape = await inspect(async (client) => {
    const { rows } = await client.query<{
      control_rows: string; jti_rows: string; state_generation: string; broker_generation: string;
    }>(
      `select (select count(*)::text from remote.v1_control_state) as control_rows,
              (select count(*)::text from remote.step_up_jti) as jti_rows,
              (select state_generation::text from remote.v1_control_state) as state_generation,
              (select broker_generation::text from remote.v1_control_state) as broker_generation`,
    );
    return rows[0];
  });
  // One singleton row, no data loss on replay, and no latch flipped by the DDL.
  assert.deepEqual(shape, {
    control_rows: '1', jti_rows: '0', state_generation: '0', broker_generation: '0',
  });
});

test('the pre-last_stop server can run and drain after the additive migration', { skip }, async () => {
  await witness.ensureLoginRole(app);
  await resetSchema();
  // Start with the old, populated singleton. Roll back only the application
  // after upgrading the schema and recording a stop with the new server.
  await inspect(client => client.query(`alter table remote.v1_control_state drop column last_stop;
    update remote.v1_control_state set broker_generation = 3, state_generation = 7, killed = true`));
  await applySchema();
  const history = { reason: 'owner-kill', at: 1_800_000_000_000 };
  const upgraded = await inspect(client => client.query(
    'update remote.v1_control_state set last_stop = $1 where last_stop is null and killed returning state_generation', [history]));
  assert.deepEqual(upgraded.rows, [{ state_generation: '7' }]);

  // Keep the old writer's statements independent of the rollback target.
  // Only the heartbeat, drain and release SQL are still shared.
  const claim = `update remote.v1_control_state set broker_generation = broker_generation + 1,
    boot_id = $1, recovery_required = recovery_required or (run_state = 'running'), run_state = 'running',
    state_generation = state_generation + 1, heartbeat_at = clock_timestamp(), updated_at = clock_timestamp()
    where singleton_id = true returning *`;
  const load = `select killed, quarantined, recovery_required, overlap_observed, revoked_node_fingerprints,
    state_generation, broker_generation, fenced_through_generation, boot_id, run_state,
    extract(epoch from heartbeat_at) * 1000 as heartbeat_at_ms, extract(epoch from updated_at) * 1000 as updated_at_ms
    from remote.v1_control_state where singleton_id = true`;
  const restrict = `update remote.v1_control_state set killed = killed or $1, quarantined = quarantined or $2,
    recovery_required = recovery_required or $3, overlap_observed = overlap_observed or $4,
    revoked_node_fingerprints = (select coalesce(array_agg(distinct fp order by fp), '{}'::text[])
    from unnest(remote.v1_control_state.revoked_node_fingerprints || $5::text[]) as fp),
    state_generation = state_generation + 1, updated_at = $6::timestamptz
    where singleton_id = true returning state_generation`;
  await asRole(app, async client => {
    const boot = 'rollback';
    const claimed = (await client.query(claim, [boot])).rows[0];
    assert.equal(claimed.broker_generation, '4');
    assert.equal(claimed.killed, true);
    const caller = [claimed.broker_generation, boot];
    const watermark = `update remote.v1_control_state set
      fenced_through_generation = greatest(fenced_through_generation, $3 - 1), updated_at = clock_timestamp()
      where singleton_id = true and broker_generation = $1 and boot_id = $2 and run_state = 'running' returning *`;
    assert.equal((await client.query(watermark, [...caller, 4])).rowCount, 1);
    const loaded = (await client.query(load)).rows[0];
    assert.equal('last_stop' in loaded, false);
    assert.equal(loaded.state_generation, '8');
    const changed = await client.query(restrict, [false, true, false, true, ['revoked'], new Date()]);
    assert.deepEqual(changed.rows, [{ state_generation: '9' }]);
    const beat = (await client.query(brokerHeartbeatSql, caller)).rows[0];
    assert.equal(beat.quarantined, true);
    assert.deepEqual(beat.revoked_node_fingerprints, ['revoked']);
    const permit = `update remote.v1_control_state set killed = false, state_generation = state_generation + 1,
      updated_at = $5::timestamptz where singleton_id = true and state_generation = $1 and broker_generation = $2
      and boot_id = $3 and run_state = 'running' and fenced_through_generation >= $2 - 1 and killed = true
      and not (revoked_node_fingerprints @> array[$4::text]) returning state_generation`;
    assert.equal((await client.query(permit, [8, ...caller, 'current', new Date()])).rowCount, 0);
    assert.equal((await client.query(permit, [9, ...caller, 'current', new Date()])).rowCount, 1);
    assert.equal((await client.query(brokerCleanStopSql, caller)).rowCount, 1);
    assert.equal((await client.query(brokerReleaseSql, caller)).rowCount, 1);
  });
  const final = await inspect(client => client.query(
    'select run_state, killed, quarantined, state_generation, last_stop from remote.v1_control_state'));
  assert.deepEqual(final.rows, [{ run_state: 'clean', killed: false, quarantined: true, state_generation: '10', last_stop: history }]);
});

test('the DDL applies before remote_app exists and grants on replay', { skip }, async () => {
  // The grant blocks are guarded: a migration that runs before the application
  // role is created must still complete, and a later replay must then grant. The
  // role is dropped as a whole — reassigning its objects would hide a leak — so
  // the schemas go first: their grants are dependencies of the role.
  await inspect(async (client) => {
    await client.query('drop schema if exists audit cascade');
    await client.query('drop schema if exists remote cascade');
  });
  await witness.dropRole(app);
  await applySchema();
  const withoutApp = await inspect(async (client) => {
    const { rows } = await client.query<{ present: boolean }>(
      'select exists (select 1 from pg_roles where rolname = $1) as present', [app],
    );
    return rows[0].present;
  });
  assert.equal(withoutApp, false, 'the DDL must not create the application login role');

  await witness.ensureLoginRole(app);
  await applySchema();
  const grants = await inspect(async (client) => {
    const { rows } = await client.query<{ table_privilege: boolean; purge: boolean; reconcile: boolean }>(
      `select exists (select 1 from information_schema.role_table_grants
                       where table_schema = 'remote' and table_name = 'v1_control_state'
                         and grantee = $1 and privilege_type = 'SELECT') as table_privilege,
              has_function_privilege($1, 'remote.remote_purge_expired_stepup_jtis()', 'EXECUTE') as purge,
              has_function_privilege($1, 'audit.reconcile_unmatched_intents(bigint, text)', 'EXECUTE') as reconcile`,
      [app],
    );
    return rows[0];
  });
  assert.deepEqual(grants, { table_privilege: true, purge: true, reconcile: true });
});

test('remote.v1_control_state matches §4.3.8 column for column', { skip }, async () => {
  await resetSchema();
  const found = await columns('v1_control_state');
  assert.deepEqual([...found.keys()], [
    'singleton_id', 'killed', 'quarantined', 'recovery_required', 'overlap_observed',
    'revoked_node_fingerprints', 'state_generation', 'broker_generation', 'fenced_through_generation',
    'boot_id', 'run_state', 'heartbeat_at', 'updated_at', 'reconcile_lock', 'last_stop', 'control_orders', 'linked_keys',
  ], 'the r2 columns state/reason/simultaneous_custody_confirmed must be gone; reconcile_lock is the inert lock column');

  const expected: Array<[string, string, string]> = [
    // A primary-key column is reported NOT NULL by PostgreSQL, which is what the
    // §4.3.8 statement yields once the parser expands the PRIMARY KEY.
    ['singleton_id', 'boolean', 'NO'],
    ['killed', 'boolean', 'NO'],
    ['quarantined', 'boolean', 'NO'],
    ['recovery_required', 'boolean', 'NO'],
    ['overlap_observed', 'boolean', 'NO'],
    ['revoked_node_fingerprints', 'ARRAY', 'NO'],
    ['state_generation', 'bigint', 'NO'],
    ['broker_generation', 'bigint', 'NO'],
    ['fenced_through_generation', 'bigint', 'NO'],
    ['boot_id', 'text', 'YES'],
    ['run_state', 'text', 'NO'],
    ['heartbeat_at', 'timestamp with time zone', 'YES'],
    ['updated_at', 'timestamp with time zone', 'NO'],
    ['reconcile_lock', 'smallint', 'NO'],
    ['last_stop', 'jsonb', 'YES'],
    ['control_orders', 'jsonb', 'NO'],
    ['linked_keys', 'jsonb', 'NO'],
  ];
  for (const [name, dataType, nullable] of expected) {
    const column = found.get(name);
    assert.ok(column, `missing column ${name}`);
    assert.equal(column.data_type, dataType, `${name} type`);
    assert.equal(column.is_nullable, nullable, `${name} nullability`);
  }

  // Defaults, as PostgreSQL stores them. A missing default on a NOT NULL column
  // without a value would make the singleton insert impossible.
  const defaults: Array<[string, RegExp | null]> = [
    ['singleton_id', /^true$/u],
    ['killed', /^false$/u],
    ['quarantined', /^false$/u],
    ['recovery_required', /^false$/u],
    ['overlap_observed', /^false$/u],
    ['revoked_node_fingerprints', /^'\{\}'::text\[\]$/u],
    ['state_generation', /^0$/u],
    ['broker_generation', /^0$/u],
    ['fenced_through_generation', /^0$/u],
    ['boot_id', null],
    ['run_state', /^'clean'::text$/u],
    ['heartbeat_at', null],
    ['updated_at', /^now\(\)$/u],
    ['reconcile_lock', /^0$/u],
  ];
  for (const [name, pattern] of defaults) {
    const column = found.get(name);
    assert.ok(column, `missing column ${name}`);
    if (pattern === null) {
      assert.equal(column.column_default, null, `${name} must have no default`);
    } else {
      assert.match(String(column.column_default), pattern, `${name} default`);
    }
  }

  // The singleton predicate, the run_state domain and the primary key.
  const constraints = await inspect(async (client) => {
    const { rows } = await client.query<{ conname: string; definition: string }>(
      `select conname, pg_get_constraintdef(oid) as definition
       from pg_constraint where conrelid = 'remote.v1_control_state'::regclass
       order by conname`,
    );
    return rows.map((row) => `${row.conname}: ${row.definition}`);
  });
  assert.deepEqual(constraints.sort(), [
    'v1_control_state_broker_generation_check: CHECK ((broker_generation >= 0))',
    'v1_control_state_fenced_through_generation_check: CHECK ((fenced_through_generation >= 0))',
    'v1_control_state_fenced_through_le_broker_check: CHECK ((fenced_through_generation <= broker_generation))',
    'v1_control_state_pkey: PRIMARY KEY (singleton_id)',
    'v1_control_state_reconcile_lock_check: CHECK ((reconcile_lock = 0))',
    'v1_control_state_run_state_check: CHECK ((run_state = ANY (ARRAY[\'running\'::text, \'clean\'::text])))',
    'v1_control_state_singleton_id_check: CHECK (singleton_id)',
    'v1_control_state_state_generation_check: CHECK ((state_generation >= 0))',
  ]);
});

test('the broker-generation fencing statements of §4.3.9 behave on the shipped row', { skip }, async () => {
  await resetSchema();
  // Boot claim: increments the generation, records the boot, fences an unclean
  // predecessor and normalizes the removal ordering.
  const claim = await asRole(app, async (client) => {
    const { rows } = await client.query<{ broker_generation: string; boot_id: string; run_state: string; recovery_required: boolean; state_generation: string }>(
      `update remote.v1_control_state
       set broker_generation = broker_generation + 1,
           boot_id = $1,
           recovery_required = recovery_required and (killed or quarantined),
           run_state = 'running',
           state_generation = state_generation + 1,
           heartbeat_at = now()
       returning broker_generation::text as broker_generation, boot_id, run_state,
                 recovery_required, state_generation::text as state_generation`,
      ['boot-a'],
    );
    return rows[0];
  });
  assert.deepEqual(claim, {
    broker_generation: '1', boot_id: 'boot-a', run_state: 'running',
    recovery_required: false, state_generation: '1',
  });

  // A second boot while the first still runs leaves the technical flag clear.
  const replacement = await asRole(app, async (client) => {
    const { rows } = await client.query<{ broker_generation: string; recovery_required: boolean }>(
      `update remote.v1_control_state
       set broker_generation = broker_generation + 1,
           boot_id = $1,
           recovery_required = recovery_required and (killed or quarantined),
           run_state = 'running',
           state_generation = state_generation + 1,
           heartbeat_at = now()
       returning broker_generation::text as broker_generation, recovery_required`,
      ['boot-b'],
    );
    return rows[0];
  });
  assert.deepEqual(replacement, { broker_generation: '2', recovery_required: false });

  // Heartbeat self-fence: a superseded broker's generation matches no row.
  const superseded = await asRole(app, async (client) => {
    const { rowCount } = await client.query(
      'update remote.v1_control_state set heartbeat_at = now() where broker_generation = $1', [1],
    );
    return rowCount;
  });
  assert.equal(superseded, 0, 'a superseded broker must learn it is fenced');

  const heartbeat = await asRole(app, async (client) => {
    const { rowCount } = await client.query(
      'update remote.v1_control_state set heartbeat_at = now() where broker_generation = $1', [2],
    );
    return rowCount;
  });
  assert.equal(heartbeat, 1, 'the live broker confirms its generation');

  // A restrictive transition increments the generation and every permissive
  // transition is a compare-and-swap on it.
  const cleared = await asRole(app, async (client) => {
    await client.query('update remote.v1_control_state set recovery_required = true, state_generation = state_generation + 1 where singleton_id = true');
    const fresh = await client.query(
      'update remote.v1_control_state set recovery_required = false, state_generation = state_generation + 1 ' +
      "where state_generation = '3'::bigint and broker_generation = '2'::bigint and recovery_required = true",
    );
    const stale = await client.query(
      'update remote.v1_control_state set recovery_required = false, state_generation = state_generation + 1 ' +
      "where state_generation = '3'::bigint and broker_generation = '2'::bigint and recovery_required = true",
    );
    return { fresh: fresh.rowCount, stale: stale.rowCount };
  });
  assert.deepEqual(cleared, { fresh: 1, stale: 0 }, 'a stale state_generation must match no row');
});

test('remote_app cannot DELETE a step-up jti but can run the purge, which spares fresh rows', { skip }, async () => {
  await resetSchema();
  const oldJti = '11111111-1111-4111-8111-111111111111';
  const freshJti = '22222222-2222-4222-8222-222222222222';
  await asRole(app, async (client) => {
    await client.query(
      "insert into remote.step_up_jti (jti, expires_at) values ($1::uuid, now() - interval '2 hours'), " +
      "($2::uuid, now() - interval '1 minute')",
      [oldJti, freshJti],
    );
    // §3.5 D4: the table-level DELETE is gone, so expired rows can only be
    // removed through the restricted function below.
    await assert.rejects(
      () => client.query('delete from remote.step_up_jti'),
      (error) => expectDenied(error, 'remote_app DELETE step_up_jti'),
    );
    await assert.rejects(
      () => client.query('delete from remote.step_up_jti where expires_at < now()'),
      (error) => expectDenied(error, 'remote_app DELETE expired step_up_jti'),
    );
    const purged = await client.query<{ purged: number }>(
      'select remote.remote_purge_expired_stepup_jtis() as purged',
    );
    assert.equal(purged.rows[0].purged, 1, 'only the row older than one hour is purged');
    const { rows } = await client.query<{ jti: string }>('select jti::text as jti from remote.step_up_jti order by jti');
    assert.deepEqual(rows.map((row) => row.jti), [freshJti], 'the fresh row survives the purge');
  });

  // A replay of the DDL must not hand the DELETE back.
  await applySchema();
  await asRole(app, async (client) => {
    await assert.rejects(
      () => client.query('delete from remote.step_up_jti'),
      (error) => expectDenied(error, 'remote_app DELETE step_up_jti after replay'),
    );
  });
});

test('the purge function is restricted: pinned search_path, owner-owned, no other grantee', { skip }, async () => {
  await resetSchema();
  const routine = await inspect(async (client) => {
    const { rows } = await client.query<{
      owner: string; security_definer: boolean; config: string[] | null; proacl: string | null; body: string;
    }>(
      `select pg_get_userbyid(proowner) as owner, prosecdef as security_definer,
              proconfig as config, proacl::text as proacl, prosrc as body
       from pg_proc where oid = 'remote.remote_purge_expired_stepup_jtis()'::regprocedure`,
    );
    return rows[0];
  });
  assert.equal(routine.owner, owner);
  assert.equal(routine.security_definer, true);
  assert.deepEqual(routine.config, ['search_path=pg_catalog, pg_temp']);
  // The fixed predicate lives in the body; no dynamic SQL, no caller hook.
  assert.match(routine.body, /expires_at < now\(\) - interval '1 hour'/u);
  assert.doesNotMatch(routine.body, /execute/iu);

  const grantees = await inspect(async (client) => {
    // The owner keeps an implicit self-grant in pg_proc.proacl (re-stamped by
    // ALTER FUNCTION ... OWNER TO), so it is skipped by OID like the shipped guard.
    const { rows } = await client.query<{ grantee: string }>(
      `select coalesce(r.rolname, 'PUBLIC') as grantee
       from pg_proc p cross join lateral aclexplode(p.proacl) acl
       left join pg_roles r on r.oid = acl.grantee
       where p.oid = 'remote.remote_purge_expired_stepup_jtis()'::regprocedure
         and acl.grantee <> p.proowner`,
    );
    return rows.map((row) => row.grantee).sort();
  });
  assert.deepEqual(grantees, [app], 'only the application role may execute the purge');

  await asRole(writer, async (client) => {
    await assert.rejects(
      () => client.query('select remote.remote_purge_expired_stepup_jtis()'),
      (error) => expectDenied(error, 'remote_audit_writer EXECUTE purge'),
    );
  });
});

/** The §4.3.9 boot claim: it UPDATEs the singleton control row. */
const claimSql = `update remote.v1_control_state
  set broker_generation = $1::bigint, boot_id = $2, run_state = 'running',
      fenced_through_generation = greatest(fenced_through_generation, $1::bigint - 1),
      state_generation = state_generation + 1, updated_at = now()
  where singleton_id = true`;

/** The restricted function call, as the application role issues it. */
const reconcileCallSql = 'select audit.reconcile_unmatched_intents($1::bigint, $2::text) as reconciled';

/** One row of a `pg_locks` wait, as the witness sees it. */
interface LockWait {
  readonly locktype: string;
  readonly relation: string | null;
  readonly mode: string;
}

/**
 * Polls pg_locks until `pid` is waiting on a ROW lock of the control row and
 * returns that wait row. Bounded so a test can never hang: the lock holder
 * commits only when the test says so, so the wait is guaranteed to appear.
 *
 * A row-lock wait on PostgreSQL 17 reads as two pg_locks entries for the
 * waiting pid: a `locktype = 'tuple'` request whose `relation` is the table
 * containing the locked row (granted — the wait itself is not on the tuple
 * lock), plus a `locktype = 'transactionid'` request on the holder's xid with
 * `not granted`. The tuple entry with `relation = remote.v1_control_state` is
 * what distinguishes this row-lock wait from a wait on the unique audit
 * index, which shows only the ungranted `transactionid` and no tuple entry
 * on the control table.
 */
async function controlRowWait(pid: number): Promise<LockWait | undefined> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const wait = await inspect(async (client) => {
      const { rows } = await client.query<LockWait>(
        `select l.locktype, l.relation::regclass::text as relation, l.mode
         from pg_locks l
         where l.pid = $1
           and l.locktype = 'tuple'
           and l.relation = 'remote.v1_control_state'::regclass
           and exists (select 1 from pg_locks w
                       where w.pid = $1 and w.locktype = 'transactionid' and not w.granted)
         limit 1`,
        [pid],
      );
      return rows[0];
    });
    if (wait !== undefined) return wait;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}

/** Asserts that `pid` is waiting on the control row's tuple lock. */
async function assertWaitingOnControlRow(pid: number, what: string): Promise<void> {
  const wait = await controlRowWait(pid);
  assert.ok(wait !== undefined, `${what} is blocked on the control row lock`);
  assert.equal(wait.locktype, 'tuple');
  assert.equal(wait.relation, 'remote.v1_control_state',
    `${what} waits on a row lock of the control table, not on an index`);
}

/** Claims generation `gen` for `boot` and advances the watermark, as the broker does after the barrier. */
async function claimGeneration(gen: number, boot: string): Promise<void> {
  await asRole(app, async (client) => {
    await client.query(claimSql, [gen, boot]);
  });
}

test('reconcile_unmatched_intents appends exactly one uncertain outcome for an orphan', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  const orphan = 'op-orphan-1';
  const answered = 'op-answered-1';
  await inspect(async (client) => {
    // An intent from an earlier generation, an intent that already has its
    // outcome, and a bare row without an op_id.
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       values ('term.in', 1, '{"opId":"op-orphan-1"}'::jsonb, $1, 'intent', 1, 'boot-a'),
              ('term.in', 1, '{"opId":"op-answered-1"}'::jsonb, $2, 'intent', 1, 'boot-a'),
              ('term.in', 1, '{"opId":"op-answered-1"}'::jsonb, $2, 'outcome', 1, 'boot-a'),
              ('trunk.connected', 1, '{}'::jsonb, null, null, null, null)`,
      [orphan, answered],
    );
  });

  const first = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(
      'select audit.reconcile_unmatched_intents($1::bigint, $2::text) as reconciled', [2, 'boot-b'],
    );
    return rows[0].reconciled;
  });
  assert.equal(first, 1, 'exactly one orphan intent is reconciled');

  const outcomes = await inspect(async (client) => {
    const { rows } = await client.query<{ op_id: string; payload: Record<string, unknown> }>(
      `select op_id, payload from audit.events where phase = 'outcome' order by op_id, id`,
    );
    return rows;
  });
  assert.equal(outcomes.length, 2, 'the answered intent keeps its single outcome');
  const reconciled = outcomes.find((row) => row.op_id === orphan);
  assert.ok(reconciled, 'the orphan gets an outcome row');
  assert.deepEqual(
    { ...reconciled.payload, brokerGeneration: String(reconciled.payload.brokerGeneration) },
    {
      opId: orphan,
      operation: 'term.in',
      outcome: 'uncertain',
      reason: 'reconciled-no-outcome',
      brokerGeneration: '1',
      bootId: 'boot-a',
    },
  );
  const answeredOutcomes = outcomes.filter((row) => row.op_id === answered);
  assert.deepEqual(answeredOutcomes.map((row) => row.payload), [{ opId: 'op-answered-1' }],
    'an intent that already has an outcome is untouched');

  // Second run: idempotent, zero rows inserted.
  const second = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(
      'select audit.reconcile_unmatched_intents($1::bigint, $2::text) as reconciled', [2, 'boot-b'],
    );
    return rows[0].reconciled;
  });
  assert.equal(second, 0, 'a second run inserts nothing');
  const total = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>('select count(*)::text as n from audit.events');
    return Number(rows[0].n);
  });
  assert.equal(total, 5, 'reconciliation only appends the one missing outcome');

  // r4 M6: a live intent of the current generation is never reconciled — there
  // is no age rule any more, so aging it past ten seconds changes nothing.
  await inspect(async (client) => {
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       values ('term.in', 1, '{"opId":"op-live"}'::jsonb, 'op-live', 'intent', 2, 'boot-b')`,
    );
  });
  const live = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(
      'select audit.reconcile_unmatched_intents(2::bigint, \'boot-b\') as reconciled',
    );
    return rows[0].reconciled;
  });
  assert.equal(live, 0, 'a live intent of the current generation is not reconciled');
  await inspect(async (client) => {
    await client.query(
      `update audit.events set occurred_at = now() - interval '11 seconds' where op_id = 'op-live'`,
    );
  });
  const aged = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(
      'select audit.reconcile_unmatched_intents(2::bigint, \'boot-b\') as reconciled',
    );
    return rows[0].reconciled;
  });
  assert.equal(aged, 0, 'r4: an aged current-generation intent is STILL not reconciled');

  // r4 barrier guard: a stale caller generation, a foreign boot identity and a
  // watermark that does not cover the caller are all rejected.
  await asRole(app, async (client) => {
    await assert.rejects(
      () => client.query('select audit.reconcile_unmatched_intents(1::bigint, \'boot-b\')'),
      (error) => { assert.match((error as Error).message, /reconciliation caller rejected/u); return true; },
      'a stale generation is rejected',
    );
    await assert.rejects(
      () => client.query('select audit.reconcile_unmatched_intents(2::bigint, \'boot-x\')'),
      (error) => { assert.match((error as Error).message, /reconciliation caller rejected/u); return true; },
      'a foreign boot identity is rejected',
    );
    await client.query(
      `update remote.v1_control_state set fenced_through_generation = 0 where singleton_id = true`,
    );
    await assert.rejects(
      () => client.query('select audit.reconcile_unmatched_intents(2::bigint, \'boot-b\')'),
      (error) => { assert.match((error as Error).message, /reconciliation caller rejected/u); return true; },
      'watermark 0 < 2 - 1: rejected before the barrier completes',
    );
  });
});

test('MINOR-6: the reconciliation insert is bounded into a batch loop, not one unbounded statement', () => {
  // The shipped body, read from the reviewed file so the rule holds without a
  // database: one unbounded INSERT over the whole orphan backlog can outlive the
  // function's 5 s statement timeout and reconcile nothing at all. The pass must
  // append a bounded number of rows per statement inside a bounded loop.
  const body = auditSchema;
  const functionBody = body.slice(
    body.indexOf('create or replace function audit.reconcile_unmatched_intents'),
    body.indexOf('alter function audit.reconcile_unmatched_intents'),
  );
  assert.ok(functionBody.length > 0, 'the reconciler function is defined in the file');
  // A loop, and a statement-level row bound inside it.
  assert.match(functionBody, /^\s*loop\s*$/mu, 'the pass appends in a loop of bounded batches');
  assert.match(functionBody, /^\s*end loop;\s*$/mu);
  assert.match(functionBody, /\blimit v_batch_size\b/iu,
    'each batch selects a bounded number of orphan intents');
  // The bound is a constant, and the loop has a statement ceiling and a clock
  // budget, so no one run can issue an unbounded amount of work.
  assert.match(functionBody, /v_batch_size\s+constant\s+integer\s*:=\s*\d+/iu,
    'the batch size is a constant');
  assert.match(functionBody, /v_max_batches\s+constant\s+integer\s*:=\s*\d+/iu,
    'the number of batches per pass is capped');
  assert.match(functionBody, /v_budget\s+constant\s+interval\s*:=\s*interval\s+'[^']+'/iu,
    'the pass stops on a wall-clock budget below the statement timeout');
  assert.match(functionBody, /clock_timestamp\(\)\s*-\s*v_started\s*>\s*v_budget/iu);
  // The count returned is the sum of the batches, not one statement's result.
  assert.match(functionBody, /v_count\s*:=\s*v_count\s*\+\s*v_batch/iu);
  // Still insert-only, still idempotent, still no dynamic SQL: the batching did
  // not become a second write path.
  assert.match(functionBody, /insert into audit\.events/iu);
  assert.match(functionBody, /on conflict \(op_id, phase\) where op_id is not null do nothing/iu);
  assert.doesNotMatch(functionBody, /\bdelete\b/iu);
  assert.doesNotMatch(functionBody, /\bupdate\s+\w[\w.]*\s+set\b/iu);
  assert.doesNotMatch(functionBody, /\bexecute\b/iu);
  // The statement timeout the batching exists to stay under is unchanged.
  assert.match(functionBody, /set statement_timeout = '5s'/iu);
});

test('MINOR-6: a backlog larger than one batch is reconciled across passes, never one unbounded statement', { skip }, async () => {
  await resetSchema();
  // Generation 1 owns far more orphan intents than one batch can append, so a
  // single unbounded pass would have to do all of it in one statement.
  const orphans = 260;
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  await inspect(async (client) => {
    const opIds = Array.from({ length: orphans }, (_, index) => `op-bulk-${index}`);
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       select 'term.in', 1, jsonb_build_object('opId', op_id), op_id, 'intent', 1, 'boot-a'
       from unnest($1::text[]) as op_id`,
      [opIds],
    );
  });

  const pass = async (): Promise<number> =>
    asRole(app, async (client) => {
      const { rows } = await client.query<{ reconciled: number }>(
        'select audit.reconcile_unmatched_intents($1::bigint, $2::text) as reconciled', [2, 'boot-b'],
      );
      return rows[0].reconciled;
    });
  const outcomeCount = async (): Promise<number> =>
    inspect(async (client) => {
      const { rows } = await client.query<{ n: string }>(
        "select count(*)::text as n from audit.events where phase = 'outcome'",
      );
      return Number(rows[0].n);
    });

  // One pass is bounded: it appends its batch and reports that count, not the
  // whole backlog. A pass that timed out would have raised and reconciled 0.
  // The boundedness evidence is the text witness above; this live test's real
  // content is drain-exactly-once (the loop below), which an unbounded single
  // statement would also satisfy on the first assertion alone.
  const first = await pass();
  assert.ok(first > 0, 'the first pass reconciles a bounded batch');
  assert.ok(first <= orphans, 'the pass reports what it appended');
  assert.equal(await outcomeCount(), first, 'the first pass appended exactly what it reported');

  // Repeated passes drain the backlog, and no intent is answered twice.
  let passes = 1;
  let total = first;
  while (total < orphans && passes < 20) {
    total += await pass();
    passes += 1;
  }
  assert.equal(total, orphans, 'the backlog is fully reconciled over successive passes');
  assert.equal(await outcomeCount(), orphans, 'exactly one outcome per orphan intent');
  const duplicates = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from (
         select op_id from audit.events where phase = 'outcome' group by op_id having count(*) > 1
       ) as repeated`,
    );
    return Number(rows[0].n);
  });
  assert.equal(duplicates, 0, 'the unique (op_id, phase) index held across every batch');

  // A drained backlog reconciles nothing on the next pass.
  assert.equal(await pass(), 0, 'a drained backlog appends nothing');
});

test('a generation claim blocks on the control row lock while a reconciliation pass holds it', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  await inspect(async (client) => {
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       values ('term.in', 1, '{"opId":"op-block-1"}'::jsonb, 'op-block-1', 'intent', 1, 'boot-a')`,
    );
  });

  await asRole(app, async (pass) => {
    await pass.query('begin');
    // The pass reads the control row FOR UPDATE inside the function and holds
    // that row lock until this transaction commits.
    const first = await pass.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
    assert.equal(Number(first.rows[0].reconciled), 1,
      'the pass reconciled the orphan while holding the row lock');

    // Connection B's generation claim UPDATEs the same row, so it must block
    // behind the pass's lock: witness the wait in pg_locks while A is open.
    const claim = new pg.Client({ connectionString: witness.urlFor(app) });
    await claim.connect();
    try {
      await claim.query('begin');
      const pid = Number((await claim.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid);
      const claiming = claim.query<{ broker_generation: string }>(
        claimSql + ' returning broker_generation::text as broker_generation', [3, 'boot-c'],
      );
      claiming.catch(() => undefined);
      await assertWaitingOnControlRow(pid, 'the claim on connection B');
      await pass.query('commit');
      const claimed = await claiming;
      assert.equal(claimed.rows[0].broker_generation, '3',
        'once the pass commits, the claim UPDATEs the row');
      await claim.query('commit');
    } finally {
      await claim.end();
    }
  });

  const outcomes = await inspect(async (client) => {
    const { rows } = await client.query<{ op_id: string; n: string }>(
      `select op_id, count(*)::text as n from audit.events
       where phase = 'outcome' group by op_id order by op_id`,
    );
    return rows;
  });
  assert.deepEqual(outcomes, [{ op_id: 'op-block-1', n: '1' }],
    'the pass appended exactly one outcome, durable after its commit');
});

test('two passes on two connections serialize on the control row lock; the second appends nothing new', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  const opIds = ['op-race-a', 'op-race-b', 'op-race-c'];
  await inspect(async (client) => {
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       select 'term.in', 1, jsonb_build_object('opId', op_id), op_id, 'intent', 1, 'boot-a'
       from unnest($1::text[]) as op_id`,
      [opIds],
    );
  });

  await asRole(app, async (a) => {
    await a.query('begin');
    const first = await a.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
    assert.equal(Number(first.rows[0].reconciled), opIds.length,
      'pass A appends every orphan inside its still-open transaction');

    // Pass B on a second connection reaches the same guard read and blocks on
    // the row lock A holds: witness the wait in pg_locks while A is open.
    const b = new pg.Client({ connectionString: witness.urlFor(app) });
    await b.connect();
    try {
      await b.query('begin');
      const pid = Number((await b.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid);
      const secondPass = b.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
      secondPass.catch(() => undefined);
      await assertWaitingOnControlRow(pid, 'pass B');
      await a.query('commit');
      const second = await secondPass;
      assert.equal(Number(second.rows[0].reconciled), 0,
        'after A commits, B re-reads the trail including A\'s appends and appends nothing new');
      await b.query('commit');
    } finally {
      await b.end();
    }
  });

  // Exact id sets: the intent set and the outcome set are identical, each
  // op_id exactly once, every appended outcome the uncertain one.
  const sets = await inspect(async (client) => {
    const { rows } = await client.query<{ phase: string; op_ids: string; uncertain: string }>(
      `select phase,
              string_agg(op_id, ',' order by op_id) as op_ids,
              count(*) filter (where payload->>'outcome' = 'uncertain'
                               and payload->>'reason' = 'reconciled-no-outcome')::text as uncertain
       from audit.events where op_id is not null group by phase order by phase`,
    );
    return rows;
  });
  assert.deepEqual(sets, [
    { phase: 'intent', op_ids: 'op-race-a,op-race-b,op-race-c', uncertain: '0' },
    { phase: 'outcome', op_ids: 'op-race-a,op-race-b,op-race-c', uncertain: '3' },
  ], 'the intent and outcome op_id sets are identical and every outcome is the uncertain one');
  const duplicates = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from (
         select op_id from audit.events where phase = 'outcome' group by op_id having count(*) > 1
       ) as repeated`,
    );
    return Number(rows[0].n);
  });
  assert.equal(duplicates, 0, 'no op_id received two outcomes');
});

test('the audit owner holds exactly SELECT plus UPDATE on the inert lock column of the control row', { skip }, async () => {
  await resetSchema();
  // The guard shape, asserted directly on the catalog.
  const acl = await inspect(async (client) => {
    const { rows } = await client.query<{
      table_privileges: string[] | null;
      lock_column_update: boolean;
      other_column_update: string;
      table_update: boolean;
      table_insert: boolean;
      table_delete: boolean;
    }>(
      // information_schema columns are domains over varchar; the cast makes the
      // aggregate a real text[] that node-postgres parses into ['SELECT'], not the
      // raw '{SELECT}' literal of an array OID it has no parser for. The owner
      // role is bound as $1: no statement here names a production role.
      `select (select array_agg(privilege_type::text order by privilege_type::text)
                 from information_schema.role_table_grants
                where table_schema = 'remote' and table_name = 'v1_control_state'
                  and grantee = $1) as table_privileges,
              has_column_privilege($1, 'remote.v1_control_state', 'reconcile_lock', 'UPDATE') as lock_column_update,
              (select count(*)::text from information_schema.columns c
                 where c.table_schema = 'remote' and c.table_name = 'v1_control_state'
                   and c.column_name <> 'reconcile_lock'
                   and has_column_privilege($1, 'remote.v1_control_state', c.column_name, 'UPDATE')) as other_column_update,
              has_table_privilege($1, 'remote.v1_control_state', 'UPDATE') as table_update,
              has_table_privilege($1, 'remote.v1_control_state', 'INSERT') as table_insert,
              has_table_privilege($1, 'remote.v1_control_state', 'DELETE') as table_delete`,
      [auditOwner],
    );
    return rows[0];
  });
  assert.deepEqual(acl, {
    table_privileges: ['SELECT'],
    lock_column_update: true,
    other_column_update: '0',
    table_update: false,
    table_insert: false,
    table_delete: false,
  }, 'exactly table-level SELECT plus UPDATE on reconcile_lock, nothing else');

  // Live denials as the audit owner (NOLOGIN, so via set role from the
  // superuser): every control-state column but the lock column is unwritable,
  // and the row lock itself is available — that is all the grant buys.
  await inspect(async (client) => {
    await client.query(`set role ${auditOwner}`);
    try {
      const locked = await client.query(
        'select singleton_id from remote.v1_control_state where singleton_id = true for update',
      );
      assert.equal(locked.rowCount, 1, 'the audit owner can take the control row lock (FOR UPDATE)');
      for (const [capability, statement] of [
        ['audit owner UPDATE killed', 'update remote.v1_control_state set killed = true where singleton_id = true'],
        ['audit owner UPDATE broker_generation', 'update remote.v1_control_state set broker_generation = 99 where singleton_id = true'],
        ['audit owner UPDATE fenced_through_generation', 'update remote.v1_control_state set fenced_through_generation = 0 where singleton_id = true'],
        ['audit owner UPDATE run_state', "update remote.v1_control_state set run_state = 'clean' where singleton_id = true"],
        ['audit owner UPDATE boot_id', "update remote.v1_control_state set boot_id = 'forged' where singleton_id = true"],
        ['audit owner INSERT control row', 'insert into remote.v1_control_state (singleton_id) values (false)'],
        ['audit owner DELETE control row', 'delete from remote.v1_control_state'],
      ] as const) {
        await assert.rejects(() => client.query(statement), (error) => expectDenied(error, capability));
      }
    } finally {
      await client.query('reset role');
    }
  });
});

test('reconcile_unmatched_intents issues no UPDATE or DELETE on the audit trail', { skip }, async () => {
  await resetSchema();
  // A trigger-free oracle: two snapshot-restoring readers cannot see the
  // function's statements, so the shipped body is read instead and the effect is
  // proven twice over — rows outside the predicate keep their byte-identical
  // payload, and the append-only table is never shortened.
  await claimGeneration(8, 'boot-c'); // watermark covers generation 7
  const body = await inspect(async (client) => {
    const { rows } = await client.query<{ body: string }>(
      "select prosrc as body from pg_proc where oid = 'audit.reconcile_unmatched_intents(bigint, text)'::regprocedure",
    );
    return rows[0].body;
  });
  assert.doesNotMatch(body, /\bdelete\b/iu, 'the reconciler must not delete');
  // The reconciler locks the control row with FOR UPDATE — carried by the
  // column-scoped UPDATE grant on the inert `reconcile_lock` — so the witness
  // still forbids UPDATE *statements* (`update <table> set ...`) in the body:
  // `for update` is a locking clause, not a write.
  assert.doesNotMatch(body, /\bupdate\s+\w[\w.]*\s+set\b/iu, 'the reconciler must not update');
  assert.match(body, /\bfor update\b/iu, 'the guard read takes the control row lock');
  assert.doesNotMatch(body, /\bexecute\b/iu, 'the reconciler must not use dynamic SQL');
  assert.match(body, /insert into audit\.events/iu);
  assert.match(body, /on conflict \(op_id, phase\)/iu);
  // r4 M6: the guard reads the control row and the watermark; no age predicate.
  assert.match(body, /fenced_through_generation >= p_current_generation - 1/iu);
  assert.doesNotMatch(body, /interval '10 seconds'/iu, 'the age-based rule is gone');

  await inspect(async (client) => {
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       values ('term.resize', 1, '{"opId":"op-keep"}'::jsonb, 'op-keep', 'intent', 7, 'boot-c')`,
    );
  });
  const fingerprint = async (): Promise<string> =>
    inspect(async (client) => {
      const { rows } = await client.query<{ digest: string }>(
        `select md5(string_agg(id || ':' || coalesce(op_id, '-') || ':' || coalesce(phase, '-') ||
                ':' || payload::text, '|' order by id)) as digest
         from audit.events`,
      );
      return rows[0].digest;
    });
  const beforeDigest = await fingerprint();
  const reconciled = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(
      'select audit.reconcile_unmatched_intents(8::bigint, \'boot-c\') as reconciled',
    );
    return rows[0].reconciled;
  });
  assert.equal(reconciled, 1);
  const afterDigest = await fingerprint();
  assert.notEqual(afterDigest, beforeDigest, 'the orphan intent gained its outcome row');

  // Strip the appended outcome and the remaining rows are byte-identical.
  const stripped = await inspect(async (client) => {
    const { rows } = await client.query<{ digest: string }>(
      `select md5(string_agg(id || ':' || coalesce(op_id, '-') || ':' || coalesce(phase, '-') ||
              ':' || payload::text, '|' order by id)) as digest
       from audit.events where not (op_id = 'op-keep' and phase = 'outcome')`,
    );
    return rows[0].digest;
  });
  assert.equal(stripped, beforeDigest, 'no existing audit row was rewritten or removed');
});

test('the audit writer still cannot SELECT, UPDATE or DELETE the audit table', { skip }, async () => {
  await resetSchema();
  await asRole(writer, async (client) => {
    await client.query(
      "insert into audit.events (event, count, payload) values ('link-connected', 1, '{}'::jsonb)",
    );
    for (const [capability, statement] of [
      ['writer SELECT', 'select id, event from audit.events'],
      ['writer UPDATE', "update audit.events set event = 'forged'"],
      ['writer DELETE', 'delete from audit.events'],
      ['writer TRUNCATE', 'truncate audit.events'],
      ['writer EXECUTE reconcile', "select audit.reconcile_unmatched_intents(1::bigint, 'boot-x')"],
    ] as const) {
      await assert.rejects(() => client.query(statement), (error) => expectDenied(error, capability));
    }
  });
  const kept = await inspect(async (client) => {
    const { rows } = await client.query<{ n: string; event: string }>(
      'select count(*)::text as n, min(event) as event from audit.events',
    );
    return rows[0];
  });
  assert.deepEqual(kept, { n: '1', event: 'link-connected' }, 'the writer appended and could not rewrite');
});

test('no statement this file ships removes a revoked node fingerprint', { skip }, async () => {
  await resetSchema();
  // Read the shipped SQL for a statement that could shrink the array. The
  // transitions of §4.3.8 are unions and latch updates: nothing re-assigns the
  // column from a caller-supplied list.
  const statements = stepUpDdl
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  assert.doesNotMatch(statements,
    /revoked_node_fingerprints\s*=\s*(?!\(|array\()/iu,
    'a plain assignment would let a caller replace the revoked list');

  // Witness: every restrictive transition is a union, and the array never shrinks
  // even when the shipped statements are replayed.
  await asRole(app, async (client) => {
    await client.query(
      `update remote.v1_control_state
       set killed = true,
           revoked_node_fingerprints = (
             select coalesce(array_agg(distinct fp order by fp), '{}'::text[])
             from unnest(revoked_node_fingerprints || array['fp-a', 'fp-b']::text[]) as fp
           ),
           state_generation = state_generation + 1
       where singleton_id = true`,
    );
    await client.query(
      `update remote.v1_control_state
       set quarantined = true,
           revoked_node_fingerprints = (
             select coalesce(array_agg(distinct fp order by fp), '{}'::text[])
             from unnest(revoked_node_fingerprints || '{}'::text[]) as fp
           ),
           state_generation = state_generation + 1
       where singleton_id = true`,
    );
    await client.query(
      `update remote.v1_control_state
       set killed = false,
           revoked_node_fingerprints = (
             select coalesce(array_agg(distinct fp order by fp), '{}'::text[])
             from unnest(revoked_node_fingerprints || '{}'::text[]) as fp
           ),
           state_generation = state_generation + 1
       where state_generation = '2'::bigint and killed = true`,
    );
  });
  await applySchema();
  const revoked = await asRole(app, async (client) => {
    const { rows } = await client.query<{ revoked_node_fingerprints: string[] }>(
      'select revoked_node_fingerprints from remote.v1_control_state where singleton_id = true',
    );
    return rows[0].revoked_node_fingerprints;
  });
  assert.deepEqual([...revoked].sort(), ['fp-a', 'fp-b'],
    'a revoked fingerprint is never reinstated, not even by a DDL replay');
});

test('r4 privileges: remote_app holds SELECT/UPDATE only on the control row, and PUBLIC holds no EXECUTE on either maintenance function', { skip }, async () => {
  await resetSchema();
  await asRole(app, async (client) => {
    await assert.rejects(
      () => client.query('insert into remote.v1_control_state (singleton_id) values (false)'),
      (error) => expectDenied(error, 'remote_app INSERT control state'),
    );
    await assert.rejects(
      () => client.query('delete from remote.v1_control_state'),
      (error) => expectDenied(error, 'remote_app DELETE control state'),
    );
    // The inert lock column is pinned to 0 by CHECK: even the table-level
    // UPDATE grant cannot write a value into it.
    await assert.rejects(
      () => client.query('update remote.v1_control_state set reconcile_lock = 1 where singleton_id = true'),
      (error) => {
        assert.equal((error as { code?: string }).code, '23514',
          'the lock column stays 0: the CHECK rejects any other value');
        return true;
      },
    );
    // The permitted pair still works.
    await client.query('select state_generation from remote.v1_control_state where singleton_id = true');
    await client.query("update remote.v1_control_state set heartbeat_at = now() where singleton_id = true");
  });
  const acl = await inspect(async (client) => {
    const { rows } = await client.query<{ purge_public: boolean; reconcile_public: boolean; purge_app: boolean; reconcile_app: boolean }>(
      `select has_function_privilege('public', 'remote.remote_purge_expired_stepup_jtis()', 'EXECUTE') as purge_public,
              has_function_privilege('public', 'audit.reconcile_unmatched_intents(bigint, text)', 'EXECUTE') as reconcile_public,
              has_function_privilege($1, 'remote.remote_purge_expired_stepup_jtis()', 'EXECUTE') as purge_app,
              has_function_privilege($1, 'audit.reconcile_unmatched_intents(bigint, text)', 'EXECUTE') as reconcile_app`,
      [app],
    );
    return rows[0];
  });
  assert.deepEqual(acl, {
    purge_public: false, reconcile_public: false,
    purge_app: true, reconcile_app: true,
  }, 'REVOKE EXECUTE FROM PUBLIC on both; EXECUTE only for remote_app');
  // The one-argument overload is gone.
  const overload = await inspect(async (client) => {
    const { rows } = await client.query<{ present: boolean }>(
      `select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'audit' and p.proname = 'reconcile_unmatched_intents'
                        and pg_get_function_identity_arguments(p.oid) = 'bigint') as present`,
    );
    return rows[0].present;
  });
  assert.equal(overload, false, 'the obsolete one-argument overload is dropped');
});

test('the shipped DDL leaks no production credential', { skip }, async () => {
  // The fixture password must never appear in a migration file.
  for (const source of [stepUpSchema, auditSchema]) {
    assert.ok(!source.includes(password), 'a schema file embeds the witness password');
  }
});

/** Inserts orphan intents of generation 1 under boot-a. */
async function seedOrphans(opIds: string[]): Promise<void> {
  await inspect(async (client) => {
    await client.query(
      `insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
       select 'term.in', 1, jsonb_build_object('opId', op_id), op_id, 'intent', 1, 'boot-a'
       from unnest($1::text[]) as op_id`,
      [opIds],
    );
  });
}

/** The outcome rows of the trail, grouped per op_id. */
async function outcomeRows(): Promise<Array<{ op_id: string; n: string }>> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ op_id: string; n: string }>(
      `select op_id, count(*)::text as n from audit.events
       where phase = 'outcome' group by op_id order by op_id`,
    );
    return rows;
  });
}

/** The backend pid of an open client. */
async function backendPid(client: pg.Client): Promise<number> {
  const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
  return Number(rows[0].pid);
}

test('M2: a stalled pass is cancelled by the server-side statement timeout, logged as a fixed label, and retried cleanly', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  await seedOrphans(['op-stall-1']);

  // A holder keeps the control row locked in an open transaction, past the
  // reconciler's statement timeout (but under the function's 5 s lock_timeout
  // only if the outer timeout did not fire first).
  const holder = new pg.Client({ connectionString: witness.urlFor(app) });
  await holder.connect();
  try {
    await holder.query('begin');
    await holder.query("update remote.v1_control_state set heartbeat_at = now() where singleton_id = true");

    const logs: string[] = [];
    // r3 MINOR: an injected real pool WITHOUT the pool startup timeout and
    // without the driver query_timeout, so the cancellation below is proven
    // to come from the pass's own `set local statement_timeout` (57014) alone,
    // not from the startup packet's defense-in-depth timeout.
    const pool = new pg.Pool({ connectionString: witness.urlFor(app) });
    const reconciler = createAuditReconciler({
      pool,
      log: (message) => logs.push(message),
      statementTimeoutMs: 1_000,
    });
    try {
      // The stalled pass: the server cancels the outer statement at 1 s
      // (57014) — well before the 5 s lock_timeout would raise 55P03 — the
      // caller logs the fixed label only and answers 0.
      const started = Date.now();
      const first = await reconciler.runOnce(2, 'boot-b');
      const elapsedMs = Date.now() - started;
      assert.equal(first, 0, 'the stalled pass answers 0');
      assert.deepEqual(logs, ['Remote audit reconcile pass failed'],
        'the caller logs the fixed label, never the error (which can carry the DSN)');
      assert.ok(elapsedMs < 4_000,
        `the pass was cancelled by the server-side statement timeout after ${elapsedMs} ms, not by lock_timeout (5 s)`);

      // Server-side witness on a raw connection: the same stall raises 57014
      // (query_canceled), proving the cancellation came from the server.
      const probe = new pg.Client({ connectionString: witness.urlFor(app) });
      await probe.connect();
      try {
        await probe.query('begin');
        await probe.query('set local statement_timeout = 1000');
        await assert.rejects(
          () => probe.query(reconcileCallSql, [2, 'boot-b']),
          (error) => {
            assert.equal((error as { code?: string }).code, '57014',
              'the server cancels the stalled statement (statement timeout), not the lock wait');
            return true;
          },
        );
      } finally {
        await probe.query('rollback').catch(() => undefined);
        await probe.end();
      }

      // Release the lock: the retry (next tick / next pass) succeeds and
      // reconciles the orphan exactly once.
      await holder.query('rollback');
      const second = await reconciler.runOnce(2, 'boot-b');
      assert.equal(second, 1, 'the retry after the stall reconciles the orphan');
      assert.deepEqual(logs, ['Remote audit reconcile pass failed'], 'only the stalled pass was logged');
      assert.deepEqual(await outcomeRows(), [{ op_id: 'op-stall-1', n: '1' }],
        'no duplicate outcome after the cancelled pass and the retry');
    } finally {
      await reconciler.close();
    }
  } finally {
    await holder.end();
  }
});

test('two passes over an empty backlog still serialize on the control row lock, never on an index', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b');
  // No orphan intents at all: nothing can contend on the unique (op_id, phase)
  // index, so any wait pass B shows can only be the control row lock.
  const a = new pg.Client({ connectionString: witness.urlFor(app) });
  await a.connect();
  const b = new pg.Client({ connectionString: witness.urlFor(app) });
  await b.connect();
  try {
    await a.query('begin');
    const first = await a.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
    assert.equal(Number(first.rows[0].reconciled), 0,
      'pass A reconciles nothing on an empty backlog but still takes the row lock in its guard read');
    await b.query('begin');
    const pid = await backendPid(b);
    const secondPass = b.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
    secondPass.catch(() => undefined);
    await assertWaitingOnControlRow(pid, 'pass B on the empty backlog');
    await a.query('commit');
    const second = await secondPass;
    assert.equal(Number(second.rows[0].reconciled), 0,
      'after A commits, B runs to completion on the same empty backlog');
    await b.query('commit');
  } finally {
    await a.end();
    await b.end();
  }
  assert.deepEqual(await outcomeRows(), [], 'two serialized passes over an empty backlog append nothing');
});

test('a generation claim that takes the row first rejects the waiting superseded reconciler after its commit', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  await seedOrphans(['op-superseded-1']);

  // Connection A claims generation 3 and holds the control row lock in an
  // open transaction; connection B's pass is still the superseded
  // generation 2 / boot-b.
  const a = new pg.Client({ connectionString: witness.urlFor(app) });
  await a.connect();
  const b = new pg.Client({ connectionString: witness.urlFor(app) });
  await b.connect();
  try {
    await a.query('begin');
    // Await the generation-claim UPDATE before launching the competing pass:
    // the claim deterministically holds the control-row lock first, so the
    // pass's wait on that lock is not a scheduling race.
    const claimed = await a.query<{ broker_generation: string }>(
      claimSql + ' returning broker_generation::text as broker_generation', [3, 'boot-c'],
    );
    assert.equal(claimed.rows[0].broker_generation, '3', 'the claim took the row first');
    await b.query('begin');
    const pid = await backendPid(b);
    const superseded = b.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
    superseded.catch(() => undefined);
    await assertWaitingOnControlRow(pid, 'the superseded pass');
    await a.query('commit');
    // After the claim commits, the guard re-evaluates under READ COMMITTED
    // against the new row version: generation 2 / boot-b matches no row any
    // more, so the waiting pass is rejected — not timed out, not run.
    await assert.rejects(
      () => superseded,
      (error) => {
        assert.match((error as Error).message, /reconciliation caller rejected/u);
        return true;
      },
    );
    await b.query('rollback');
  } finally {
    await a.end();
    await b.end();
  }
  assert.deepEqual(await outcomeRows(), [], 'the rejected superseded pass appended no outcome');

  // The new generation's pass reconciles the orphan exactly once.
  const reconciled = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(reconcileCallSql, [3, 'boot-c']);
    return rows[0].reconciled;
  });
  assert.equal(reconciled, 1, 'the current generation reconciles the orphan');
  assert.deepEqual(await outcomeRows(), [{ op_id: 'op-superseded-1', n: '1' }],
    'exactly one outcome, appended only by the accepted caller');
});

test('a pass that outlives lock_timeout is rejected (55P03) and the retry reconciles each orphan exactly once', { skip }, async () => {
  await resetSchema();
  await claimGeneration(2, 'boot-b'); // watermark now covers generation 1
  const opIds = ['op-lock-1', 'op-lock-2'];
  await seedOrphans(opIds);

  // A holder keeps the control row locked in an open transaction.
  const holder = new pg.Client({ connectionString: witness.urlFor(app) });
  await holder.connect();
  const waiter = new pg.Client({ connectionString: witness.urlFor(app) });
  await waiter.connect();
  try {
    await holder.query('begin');
    await holder.query("update remote.v1_control_state set heartbeat_at = now() where singleton_id = true");
    await waiter.query('begin');
    const pid = await backendPid(waiter);
    const stalled = waiter.query<{ reconciled: string }>(reconcileCallSql, [2, 'boot-b']);
    stalled.catch(() => undefined);
    await assertWaitingOnControlRow(pid, 'the pass waiting on the holder');
    // lock_timeout (5 s, set inside the function) bounds only this lock wait:
    // the pass is rejected with 55P03 — no outer deadline cancels it first
    // (this raw connection sets no statement_timeout).
    await assert.rejects(
      () => stalled,
      (error) => {
        assert.equal((error as { code?: string }).code, '55P03',
          'the lock wait ended in lock timeout, not in a statement cancellation');
        return true;
      },
    );
    await waiter.query('rollback');
    // Release the lock: the retry succeeds and appends each orphan exactly once.
    await holder.query('rollback');
  } finally {
    await holder.end();
    await waiter.end();
  }

  const retried = await asRole(app, async (client) => {
    const { rows } = await client.query<{ reconciled: number }>(reconcileCallSql, [2, 'boot-b']);
    return rows[0].reconciled;
  });
  assert.equal(retried, opIds.length, 'the retry after the lock timeout reconciles the whole backlog');
  assert.deepEqual(await outcomeRows(), opIds.map((op_id) => ({ op_id, n: '1' })),
    'no duplicate outcomes after the lock timeout and the successful retry');
});

/** Column ACL entries of a remote table, as `grantee|column|privilege[|grantable]`. */
async function columnAcl(table: string): Promise<string[]> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ entry: string }>(
      `select coalesce(r.rolname, 'PUBLIC') || '|' || a.attname || '|' || acl.privilege_type ||
              case when acl.is_grantable then '|grantable' else '' end as entry
       from pg_class t
       join pg_namespace n on n.oid = t.relnamespace
       join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
       cross join lateral aclexplode(a.attacl) acl
       left join pg_roles r on r.oid = acl.grantee
       where n.nspname = 'remote' and t.relname = $1 and t.relkind = 'r'
       order by 1`,
      [table],
    );
    return rows.map((row) => row.entry);
  });
}

test('replaying the migration rejects or removes an injected unauthorized column grant, another grantee, and a grant option on reconcile_lock', { skip }, async () => {
  await resetSchema();
  const allowed = [`${auditOwner}|reconcile_lock|UPDATE`];
  assert.deepEqual(await columnAcl('v1_control_state'), allowed,
    'a clean install holds exactly the one lock-column grant');

  /**
   * Injects `inject`, replays the migration and requires the replay to reject
   * it (the shipped guard raises) or remove it (the entry is gone from the
   * catalog); then removes the injection and requires a clean replay to
   * converge on exactly the allowed ACL.
   */
  const expectReplayRejectsOrRemoves = async (
    label: string,
    inject: string,
    remove: string,
    present: () => Promise<boolean>,
  ): Promise<void> => {
    await inspect(async (client) => { await client.query(inject); });
    assert.ok(await present(), `${label}: the violation is in place before the replay`);
    let rejected = false;
    try {
      await applySchema();
    } catch (error) {
      assert.match((error as Error).message, /unexpected column privilege/u,
        `${label}: the guard rejected the replay`);
      rejected = true;
    }
    if (!rejected) {
      assert.equal(await present(), false, `${label}: the replay removed the violation`);
    }
    await inspect(async (client) => { await client.query(remove); });
    await applySchema();
    assert.deepEqual(await columnAcl('v1_control_state'), allowed,
      `${label}: a clean replay converges on exactly the allowed column ACL`);
  };

  // An unauthorized column grant to the audit owner: UPDATE on a real state
  // column, not the inert lock column.
  await expectReplayRejectsOrRemoves(
    'an unauthorized column grant',
    `grant update (killed) on remote.v1_control_state to ${auditOwner}`,
    `revoke update (killed) on remote.v1_control_state from ${auditOwner}`,
    async () => (await columnAcl('v1_control_state')).some((entry) => entry.includes('|killed|')),
  );

  // Another grantee on the lock column itself.
  const probe = uniqueRole(witness, 'probe');
  await witness.ensureOwnerRole(probe);
  try {
    await expectReplayRejectsOrRemoves(
      'another grantee on the lock column',
      `grant update (reconcile_lock) on remote.v1_control_state to ${probe}`,
      `revoke update (reconcile_lock) on remote.v1_control_state from ${probe}`,
      async () => (await columnAcl('v1_control_state')).some((entry) => entry.startsWith(`${probe}|`)),
    );
  } finally {
    await witness.dropRole(probe);
  }

  // WITH GRANT OPTION on the lock column: the allowed shape has no grant option.
  await expectReplayRejectsOrRemoves(
    'a WITH GRANT OPTION on the lock column',
    `grant update (reconcile_lock) on remote.v1_control_state to ${auditOwner} with grant option`,
    `revoke update (reconcile_lock) on remote.v1_control_state from ${auditOwner}`,
    async () => (await columnAcl('v1_control_state'))
      .includes(`${auditOwner}|reconcile_lock|UPDATE|grantable`),
  );
});

test('replaying the migration rejects a column grant on remote.step_up_jti and a schema USAGE grant option on remote', { skip }, async () => {
  await resetSchema();
  // A column-level UPDATE on expires_at for the application role would let it
  // extend a single-use proof's lifetime while every table-level grant stays
  // green; the new column guard must catch it on replay.
  await inspect(async (client) => {
    await client.query(`grant update (expires_at) on remote.step_up_jti to ${app}`);
  });
  await assert.rejects(
    () => applySchema(),
    (error) => {
      assert.match((error as Error).message,
        /unexpected column privilege UPDATE on remote\.step_up_jti\.expires_at/u);
      return true;
    },
  );
  await inspect(async (client) => {
    await client.query(`revoke update (expires_at) on remote.step_up_jti from ${app}`);
  });

  // USAGE on schema remote WITH GRANT OPTION for a role that may hold USAGE:
  // pg_namespace.nspacl is the only place the grant option is visible.
  await inspect(async (client) => {
    await client.query(`grant usage on schema remote to ${app} with grant option`);
  });
  await assert.rejects(
    () => applySchema(),
    (error) => {
      assert.match((error as Error).message, /unexpected schema USAGE grant option on remote/u);
      return true;
    },
  );
  await inspect(async (client) => {
    await client.query(`revoke usage on schema remote from ${app}`);
  });

  // A clean replay converges: no column privilege on the JTI table, and only
  // the schema owner holds a grant option in nspacl.
  await applySchema();
  assert.deepEqual(await columnAcl('step_up_jti'), [], 'no column privilege exists on remote.step_up_jti');
  const nspacl = await inspect(async (client) => {
    const { rows } = await client.query<{ entry: string }>(
      `select coalesce(r.rolname, 'PUBLIC') || '|' || acl.privilege_type ||
              case when acl.is_grantable then '|grantable' else '' end as entry
       from pg_namespace n, lateral aclexplode(n.nspacl) acl
       left join pg_roles r on r.oid = acl.grantee
       where n.nspname = 'remote' order by 1`,
    );
    return rows.map((row) => row.entry);
  });
  assert.ok(nspacl.includes(`${app}|USAGE`), 'the application role still holds plain USAGE on remote');
  assert.ok(!nspacl.some((entry) => entry.endsWith('|grantable') && !entry.startsWith(`${owner}|`)),
    'only the schema owner may hold a grant option on remote');
});
