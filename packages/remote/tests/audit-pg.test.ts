import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { AuditPgSink, auditReadinessProbeSql } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import {
  createWitnessDatabase,
  dropWitnessDatabase,
  password,
  skip,
  uniqueRole,
  type WitnessDatabase,
} from './fixtures/pg-database.ts';

/**
 * Live witness for the append-only audit trail. `make test-remote-db` starts a
 * pinned PostgreSQL 17 container and exports REMOTE_DB_SERVER_URL for the
 * superuser; the test then creates a private database and applies both
 * reviewed SQL files in the migration Job's order (step-up / control-state
 * first, then the extended audit schema) as the owner-applying role.
 *
 * The cluster roles the DDL expects (`remote_app`, `remote_audit_writer`) are
 * created under a per-database suffix here, so this file never shares a role
 * with the other live-DB files: each file runs on its own database with its
 * own role names.
 */
const schemaUrl = new URL('../deploy/sql/audit-schema.sql', import.meta.url);
const schema = readFileSync(schemaUrl, 'utf8');
// r4: the two-argument reconciler reads remote.v1_control_state (barrier guard
// and fencing watermark), so the witness database also applies the remote
// schema and seeds a claimed control row.
const stepUpSchemaUrl = new URL('../deploy/sql/step-up-schema.sql', import.meta.url);
const stepUpSchema = readFileSync(stepUpSchemaUrl, 'utf8');

/** Application role suffix: the DDL must leave it with no privilege. */
const appSuffix = 'app';
/** Audit writer suffix: INSERT on `audit.events` and nothing else. */
const writerSuffix = 'audit_w'

let witness: WitnessDatabase;
let app: string;
let writer: string;
/** The reviewed DDL with the cluster role names of this file. */
let ddl: string;
let stepUpDdl: string;

const writerUrl = (): string => witness.urlFor(writer);
const appUrl = (): string => witness.urlFor(app);

/**
 * `deploy/sql/audit-schema.sql` with the production role names substituted for
 * this file's, and its comments dropped: prose may name a production role, the
 * statements may not. `audit_owner` stays literal: it is created by the DDL
 * itself and is the role the guard compares against.
 *
 * `remote_app` is also bound here: the DDL grants that role EXECUTE on the
 * restricted reconciliation function, so the statements name it as well.
 */
function bindRoles(source: string): string {
  // Whole-token substitution, the same shape the SQL uses: an unquoted DDL
  // target, a quoted literal, an array element or a raised message. Both roles
  // are substituted in the statements and in the strings the guard raises.
  const bound = source
    .replaceAll('remote_audit_writer', writer)
    .replaceAll('remote_app', app);
  // Each production name must survive only as part of its bound identifier, so
  // whole identifiers are compared rather than substrings.
  const statements = bound
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  const production = new Set(['remote_app', 'remote_audit_writer']);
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
  // for an unrelated reason, which would not witness a grant.
  assert.equal(failure.code, '42501', capability + ' failed with ' + failure.code + ': ' + failure.message);
  return true;
}

async function applySchema(role = witness.adminUrl): Promise<void> {
  const client = new pg.Client({ connectionString: role });
  await client.connect();
  try {
    // The Job's order: the step-up / control-state migration first, then the
    // audit schema whose reconciler reads remote.v1_control_state.
    await client.query(stepUpDdl);
    await client.query(ddl);
    // Seed a claimed control row so the reconciler's barrier guard passes for
    // generation 1 / boot-x with the watermark covering generation 0.
    await client.query(
      `update remote.v1_control_state
       set broker_generation = 1, boot_id = 'boot-x', run_state = 'running',
           fenced_through_generation = 0, state_generation = state_generation + 1
       where singleton_id = true`,
    );
  } finally {
    await client.end();
  }
}

/**
 * Drops a probe role. Its grants are dependencies of the role, so they go
 * first: `drop owned by` sees no object beyond this database, which is the
 * whole point of the private database.
 */
async function dropRole(role: string): Promise<void> {
  await witness.dropRole(role);
}

async function createProbeRole(base: string): Promise<string> {
  const role = uniqueRole(witness, base);
  await witness.ensureOwnerRole(role);
  return role;
}

/**
 * The DDL must also apply before `remote_app` exists: nothing may reference that
 * role outside a guarded block. The writer role exists, because the grants need
 * it; only the application role is absent.
 */
async function ensureDatabase(options: { withoutAppRole?: boolean } = {}): Promise<void> {
  await witness.inspect(async (admin) => {
    if (options.withoutAppRole) {
      // Dropping the schema first drops the grants that depend on the roles.
      await admin.query('drop schema if exists audit cascade');
      await admin.query('drop schema if exists remote cascade');
      await dropRole(app);
      await witness.ensureLoginRole(writer);
      return;
    }
    // The DDL creates the NOLOGIN owner; the login roles belong to the test.
    await witness.ensureLoginRole(writer);
    await witness.ensureLoginRole(app);
    await admin.query('drop schema if exists audit cascade');
      await admin.query('drop schema if exists remote cascade');
  });
  await applySchema();
}

/** Runs `run` with a superuser client on this file's database, closed after. */
async function inspect<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  return witness.inspect(run);
}

async function rowCount(): Promise<number> {
  return inspect(async (client) => {
    const { rows } = await client.query<{ n: string }>('select count(*)::text as n from audit.events');
    return Number(rows[0].n);
  });
}

/**
 * Grant as audit_owner, then replay the guard. `audit.events` and its sequence
 * belong to that role, so it can hand out a privilege the guard must reject.
 */
async function grantAsOwner(statement: string): Promise<void> {
  await inspect(async (client) => {
    await client.query('set role audit_owner');
    await client.query(statement);
    await client.query('reset role');
  });
}

/** Applies the DDL again and returns the guard's error message, if it raised. */
async function replayGuard(): Promise<string | undefined> {
  const client = new pg.Client({ connectionString: witness.adminUrl });
  await client.connect();
  try {
    await client.query(ddl);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.end();
  }
}

before(async () => {
  if (skip) return;
  witness = await createWitnessDatabase('remote_audit');
  app = witness.role(appSuffix);
  writer = witness.role(writerSuffix);
  ddl = bindRoles(schema);
  stepUpDdl = bindRoles(stepUpSchema);
});

after(async () => {
  if (skip) return;
  await dropWitnessDatabase(witness);
});

test('the schema file declares the owner, revokes PUBLIC and grants the writer insert only', () => {
  assert.match(schema, /create role audit_owner nologin/);
  assert.match(schema, /create schema if not exists audit authorization audit_owner/);
  assert.match(schema, /revoke all on schema audit from public/i);
  assert.match(schema, /revoke all on audit\.events from public/i);
  assert.match(schema, /grant usage on schema audit to remote_audit_writer/i);
  assert.match(schema, /grant insert on audit\.events to remote_audit_writer/i);
  // r4 extended schema: write-ahead intent/outcome pairs and the corrected
  // two-argument reconciler; the reason lives in the payload, not a column.
  assert.match(schema, /add column if not exists op_id text/);
  assert.match(schema, /add column if not exists phase text/);
  assert.match(schema, /events_op_id_phase_key/);
  assert.match(schema, /drop function if exists audit\.reconcile_unmatched_intents\(bigint\)/);
  assert.match(schema, /create or replace function audit\.reconcile_unmatched_intents\(p_current_generation bigint, p_boot_id text\)/);
  assert.match(schema, /'reason', 'reconciled-no-outcome'/);
  assert.doesNotMatch(schema, /add column if not exists reason/i);
  // r4 item 18: the barrier guard inside the function.
  assert.match(schema, /run_state = 'running'/);
  assert.match(schema, /broker_generation = p_current_generation/);
  assert.match(schema, /boot_id = p_boot_id/);
  assert.match(schema, /fenced_through_generation >= p_current_generation - 1/);
  // The maintenance function loses PUBLIC EXECUTE.
  assert.match(schema, /revoke execute on function audit\.reconcile_unmatched_intents\(bigint, text\) from public/i);
  // The application role reaches the audit trail only through the restricted
  // reconciliation function: schema USAGE (PostgreSQL resolves the routine's
  // schema before it checks EXECUTE) plus EXECUTE, never a table privilege.
  assert.match(schema, /grant usage on schema audit to remote_app/i);
  assert.match(schema,
    /grant execute on function audit\.reconcile_unmatched_intents\(bigint, text\) to remote_app/i);
  // Its only reach on the table itself is removed explicitly: no row grant, no
  // sequence grant (checked by the guard below).
  assert.match(schema, /revoke all on audit\.events from remote_app/i);
  // An identity insert needs no sequence privilege, so the writer gets none.
  assert.doesNotMatch(schema, /grant\s+\w+\s+on\s+sequence[^;]*remote_audit_writer/i);
  assert.doesNotMatch(schema, /grant\s+(?:select|update|delete|truncate|all)\s+on\s+audit\.events\s+to/i);
  // remote_app specifically holds no table or sequence grant on the audit trail at all,
  // INSERT included.
  assert.doesNotMatch(schema, /grant\s+(?:select|update|delete|truncate|insert|all)\s+on\s+audit\.events\s+to\s+remote_app/i);
  assert.doesNotMatch(schema, /grant\s+\w+\s+on\s+sequence[^;]*remote_app/i);
  // The only thing remote_app may be granted on the audit table or its schema is
  // USAGE (needed to resolve the function) — no SELECT, INSERT, UPDATE, DELETE or
  // TRUNCATE, and nothing at all on the table.
  assert.doesNotMatch(schema,
    /grant\s+(?!usage\s+on\s+schema\s+audit\b)\w+\s+on\s+(?:schema\s+)?audit(?:\.[a-z_]+)?\s+to\s+remote_app/i);
  // Every statement that names a login role is guarded, so the DDL applies on a
  // cluster where that role does not exist yet. The grants to the writer are
  // inside its guard; nothing may reference remote_app unguarded.
  assert.match(schema,
    /if exists \(select 1 from pg_roles where rolname = 'remote_app'\) then[^$]*revoke all on all sequences in schema audit from remote_app;/i);
  // The SECURITY DEFINER reconciler reads and locks the control row through
  // explicit USAGE + SELECT + UPDATE on exactly the one inert lock column —
  // never through membership in remote_owner (membership would carry effective
  // DELETE and TRUNCATE through inheritance while staying invisible to the
  // direct-grant guards) and never through a table-level UPDATE, which the
  // step-up guard rejects as a leak. The column-scoped UPDATE on
  // `reconcile_lock` is what carries the FOR UPDATE row lock.
  assert.match(schema, /grant usage on schema remote to audit_owner/i);
  assert.match(schema, /grant select on remote\.v1_control_state to audit_owner/i);
  assert.match(schema, /grant update \(reconcile_lock\) on remote\.v1_control_state to audit_owner/i);
  assert.doesNotMatch(schema, /grant select, update on remote\.v1_control_state to audit_owner/i);
  assert.doesNotMatch(schema, /grant\s+remote_owner\s+to\s+audit_owner/i);
  assert.match(schema, /pg_has_role\('audit_owner', 'remote_owner', 'member'\)/);
  // The same grants are mirrored in the step-up file for the opposite apply
  // order, which owns the lock column, its CHECK and the fail-closed guard.
  assert.match(stepUpSchema, /reconcile_lock smallint not null default 0/);
  assert.match(stepUpSchema, /check \(reconcile_lock = 0\)/);
  assert.match(stepUpSchema, /grant update \(reconcile_lock\) on remote\.v1_control_state to audit_owner/i);
  assert.match(stepUpSchema, /audit_owner lacks UPDATE on remote\.v1_control_state\.reconcile_lock/);
  assert.match(schema,
    /if not exists \(select 1 from pg_roles where rolname = 'remote_audit_writer'\) then[\s\S]*?create role remote_audit_writer login[\s\S]*?end if;\s*end\s*\$\$;/i);
  assert.match(schema,
    /if exists \(select 1 from pg_roles where rolname = 'remote_audit_writer'\) then\s*grant usage on schema audit to remote_audit_writer;\s*grant insert on audit\.events to remote_audit_writer;/i);
  // The guard checks the writer's privileges, the sequence grants and CREATE.
  assert.match(schema, /remote_audit_writer[\s\S]*privilege_type <> all \(writer_privileges\)/i);
  assert.match(schema, /is_grantable = 'YES'/i);
  // The sequence grants come from the ACL, not the information schema, because
  // that view never reports a sequence SELECT.
  assert.match(schema, /sequences\.relkind = 'S'/i);
  assert.match(schema, /cross join lateral aclexplode\(sequences\.relacl\)/i);
  assert.match(schema, /object_type = 'SEQUENCE'/i);
  assert.match(schema, /acl\.privilege_type = 'CREATE'/i);
  // Column grants come from the column ACLs: none may exist on audit.events.
  assert.match(schema, /aclexplode\(attrs\.attacl\)/i);
  assert.match(schema, /unexpected column privilege .* on audit\.events/u);
  // Schema USAGE with the grant option would allow re-granting the namespace.
  assert.match(schema, /unexpected schema USAGE grant option on audit/u);
  // The platform allowlist hook is declared and empty: no role is added today.
  assert.match(schema, /platform_roles text\[\] := '\{\}'/i);
});

test('applying the DDL twice is idempotent', { skip }, async () => {
  await ensureDatabase();
  const before = await rowCount();
  await applySchema();
  await applySchema();
  const owner = await inspect(async (client) => {
    const { rows } = await client.query<{ schema_owner: string; table_owner: string }>(
      `select (select rolname from pg_roles r join pg_namespace n on n.nspowner = r.oid where n.nspname = 'audit') as schema_owner,
              (select rolname from pg_roles r join pg_class c on c.relowner = r.oid
                join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'audit' and c.relname = 'events') as table_owner`,
    );
    return rows[0];
  });
  assert.equal(owner.schema_owner, 'audit_owner');
  assert.equal(owner.table_owner, 'audit_owner');
  assert.equal(await rowCount(), before);
});

test('the DDL applies before remote_app exists', { skip }, async () => {
  await ensureDatabase({ withoutAppRole: true });
  const roles = await inspect(async (client) => {
    const { rows } = await client.query<{ remote_app: boolean; audit_owner: boolean }>(
      `select exists (select 1 from pg_roles where rolname = $1) as remote_app,
              exists (select 1 from pg_roles where rolname = 'audit_owner') as audit_owner`,
      [app],
    );
    return rows[0];
  });
  assert.deepEqual(roles, { remote_app: false, audit_owner: true });
  // The DDL ran to completion (the table and the writer grant exist) and is a
  // replay candidate before the role is created.
  await applySchema();
  const grants = await inspect(async (client) => {
    const { rows } = await client.query<{ granted: boolean }>(
      `select exists (select 1 from information_schema.role_table_grants
        where table_schema = 'audit' and table_name = 'events'
          and grantee = $1 and privilege_type = 'INSERT') as granted`,
      [writer],
    );
    return rows[0].granted;
  });
  assert.equal(grants, true);
  // Restore the shared fixture for the following tests, which run in order.
  await ensureDatabase();
});

test('the guard rejects a writer privilege beyond INSERT', { skip }, async () => {
  for (const statement of [
    `grant select on audit.events to ${writer}`,
    `grant update on audit.events to ${writer}`,
    `grant delete on audit.events to ${writer}`,
    `grant truncate on audit.events to ${writer}`,
    `grant select on audit.events to ${writer} with grant option`,
  ]) {
    await ensureDatabase();
    assert.equal(await replayGuard(), undefined, 'the clean DDL must pass the guard');
    await grantAsOwner(statement);
    assert.match(String(await replayGuard()),
      new RegExp(`unexpected privilege .* for ${writer}`), statement);
  }
  await ensureDatabase();
});

test('the guard rejects a column grant on audit.events', { skip }, async () => {
  await ensureDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'audit_probe') then
      create role audit_probe nologin; end if; end $$;`);
  });
  for (const statement of [
    `grant select (payload) on audit.events to ${writer}`,
    `grant update (event) on audit.events to ${writer}`,
    'grant select (payload) on audit.events to audit_probe',
  ]) {
    await ensureDatabase();
    assert.equal(await replayGuard(), undefined, 'the clean DDL must pass the guard');
    await grantAsOwner(statement);
    assert.match(String(await replayGuard()),
      /unexpected column privilege .* on audit\.events/u, statement);
  }
  await grantAsOwner('revoke all (payload) on audit.events from audit_probe');
  await grantAsOwner(`revoke all (payload) on audit.events from ${writer}`);
  await grantAsOwner(`revoke all (event) on audit.events from ${writer}`);
  await inspect(async (client) => client.query('drop role if exists audit_probe'));
  await ensureDatabase();
});

test('the guard rejects a schema USAGE grant option', { skip }, async () => {
  await ensureDatabase();
  await inspect(async (client) => {
    await client.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'audit_probe') then
      create role audit_probe nologin; end if; end $$;`);
  });
  for (const statement of [
    'grant usage on schema audit to audit_probe with grant option',
    `grant usage on schema audit to ${writer} with grant option`,
  ]) {
    await ensureDatabase();
    assert.equal(await replayGuard(), undefined, 'the clean DDL must pass the guard');
    await grantAsOwner(statement);
    assert.match(String(await replayGuard()),
      /unexpected schema USAGE grant option on audit/u, statement);
  }
  await grantAsOwner('revoke usage on schema audit from audit_probe');
  await inspect(async (client) => client.query('drop role if exists audit_probe'));
  await ensureDatabase();
});

test('the guard rejects a sequence grant and a schema CREATE', { skip }, async () => {
  await ensureDatabase();
  const probe = await createProbeRole('probe');
  const sequence = async () => {
    const { rows } = await inspect(async (client) => client.query<{ seq: string }>(
      `select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as seq
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'audit' and c.relkind = 'S'`));
    assert.equal(rows.length, 1, 'the audit schema holds exactly one sequence');
    return rows[0].seq;
  };
  for (const grant of [`grant usage on sequence %s to ${probe}`, `grant select on sequence %s to ${probe}`]) {
    await ensureDatabase();
    await grantAsOwner(grant.replace('%s', await sequence()));
    assert.match(String(await replayGuard()),
      new RegExp(`unexpected sequence privilege on schema audit for ${probe}`), grant);
  }

  await ensureDatabase();
  await grantAsOwner(`grant create on schema audit to ${probe}`);
  assert.match(String(await replayGuard()), new RegExp(`unexpected schema CREATE on audit for ${probe}`));
  // A schema CREATE grant must be revoked before the role can be dropped.
  await grantAsOwner(`revoke create on schema audit from ${probe}`);
  await dropRole(probe);

  // Only the schema owner holds CREATE, never the writer. (A PUBLIC grant cannot
  // be witnessed by a replay: the DDL revokes PUBLIC before the guard runs.)
  await ensureDatabase();
  await grantAsOwner(`grant create on schema audit to ${writer}`);
  assert.match(String(await replayGuard()), new RegExp(`unexpected schema CREATE on audit for ${writer}`));
  await grantAsOwner(`revoke create on schema audit from ${writer}`);
  await ensureDatabase();
});

test('the guard allowlists a platform backup role without granting one now', { skip }, async () => {
  await ensureDatabase();
  const backup = await createProbeRole('backup');
  await grantAsOwner(`grant select on audit.events to ${backup}`);
  // With the allowlist empty the platform role is a back door.
  assert.match(String(await replayGuard()), new RegExp(`unexpected privilege on audit\\.events for ${backup}`));

  // The hook is the declared array: a listed role passes the guard, including
  // the schema USAGE a pg_dump backup needs. Both grants are still on the role.
  const allowlisted = ddl.replace("platform_roles text[] := '{}'",
    `platform_roles text[] := array['${backup}']`);
  assert.notEqual(allowlisted, ddl, 'the allowlist declaration moved');
  await grantAsOwner(`grant usage on schema audit to ${backup}`);
  const guard = new pg.Client({ connectionString: witness.adminUrl });
  await guard.connect();
  try {
    await guard.query(allowlisted);
  } finally {
    await guard.end();
  }
  // The grants are dependencies of the role: drop the schema, then the role.
  await inspect(async (client) => { await client.query('drop schema if exists audit cascade'); await client.query('drop schema if exists remote cascade'); });
  await dropRole(backup);
  await ensureDatabase();
});

test('the writer appends through the sink and cannot read, rewrite or erase', { skip }, async () => {
  await ensureDatabase();
  const sink = new AuditPgSink<BrokerReceipt>({ connectionString: writerUrl() });
  try {
    assert.equal(await sink.isReady(), true);
    await sink.append({ event: 'browser-connected', count: 1 });
    await sink.append({ event: 'control-granted', count: 2 });
  } finally {
    await sink.close();
  }

  const stored = await inspect(async (client) => {
    const { rows } = await client.query<{ event: string; count: number; payload: unknown }>(
      'select event, count, payload from audit.events order by id',
    );
    return rows;
  });
  assert.deepEqual(stored, [
    { event: 'browser-connected', count: 1, payload: { event: 'browser-connected', count: 1 } },
    { event: 'control-granted', count: 2, payload: { event: 'control-granted', count: 2 } },
  ]);

  const connection = new pg.Client({ connectionString: writerUrl() });
  await connection.connect();
  try {
    await assert.rejects(connection.query('update audit.events set event = $1', ['tampered']),
      (error) => expectDenied(error, 'writer UPDATE'));
    await assert.rejects(connection.query('delete from audit.events'),
      (error) => expectDenied(error, 'writer DELETE'));
    await assert.rejects(connection.query('truncate audit.events'),
      (error) => expectDenied(error, 'writer TRUNCATE'));
    await assert.rejects(connection.query('select id, event from audit.events'),
      (error) => expectDenied(error, 'writer SELECT'));
    // The restricted reconciliation function also inserts as audit_owner, so the
    // writer must not hold EXECUTE on it: that would be an indirect append.
    await assert.rejects(connection.query("select audit.reconcile_unmatched_intents(1::bigint, 'boot-x')"),
      (error) => expectDenied(error, 'writer EXECUTE reconcile_unmatched_intents'));
  } finally {
    await connection.end();
  }
  // The append-only guarantee: the tampering attempts changed nothing.
  assert.equal(await rowCount(), 2);
});

test('the application role holds no table privilege on the audit trail and only the guarded reconciler', { skip }, async () => {
  await ensureDatabase();
  // A writer append gives the revoked SELECT something to hide.
  const sink = new AuditPgSink<BrokerReceipt>({ connectionString: writerUrl() });
  try {
    await sink.append({ event: 'link-disconnected', count: 1 });
  } finally {
    await sink.close();
  }
  const application = new pg.Client({ connectionString: appUrl() });
  await application.connect();
  try {
    // The application role holds no TABLE privilege on audit.events: it reaches
    // the audit trail through EXECUTE on audit.reconcile_unmatched_intents, and
    // PostgreSQL resolves that routine's schema before it checks EXECUTE, so the
    // role does hold USAGE on schema audit. That USAGE buys no table privilege,
    // so the witness proves twice that every direct statement fails on the table:
    // once as deployed, and once with the USAGE grant removed, to show the denial
    // does not depend on it.
    for (const [capability, statement] of [
      ['remote_app INSERT', "insert into audit.events (event, count, payload) values ('forged', 1, '{}'::jsonb)"],
      ['remote_app SELECT', 'select event from audit.events'],
      ['remote_app UPDATE', "update audit.events set event = 'forged'"],
      ['remote_app DELETE', 'delete from audit.events'],
      ['remote_app TRUNCATE', 'truncate audit.events'],
    ] as const) {
      await assert.rejects(application.query(statement), (error) => {
        expectDenied(error, capability);
        // The INSERT may report the sequence or the table: both are denials.
        assert.match((error as Error).message, /permission denied for (?:table|sequence) events/);
        return true;
      });
    }

    await inspect(async (client) => {
      await client.query(`revoke usage on schema audit from ${app}`);
    });
    try {
      for (const [capability, statement] of [
        ['remote_app INSERT without schema usage', "insert into audit.events (event, count, payload) values ('forged', 1, '{}'::jsonb)"],
        ['remote_app SELECT without schema usage', 'select event from audit.events'],
        ['remote_app UPDATE without schema usage', "update audit.events set event = 'forged'"],
        ['remote_app DELETE without schema usage', 'delete from audit.events'],
        ['remote_app TRUNCATE without schema usage', 'truncate audit.events'],
      ] as const) {
        await assert.rejects(application.query(statement), (error) => {
          expectDenied(error, capability);
          assert.match((error as Error).message, /permission denied for schema audit/);
          return true;
        });
      }
      // The restricted function is unreachable without schema USAGE: EXECUTE
      // alone is not enough, which is why the DDL grants the USAGE explicitly.
      await assert.rejects(
        application.query("select audit.reconcile_unmatched_intents(1::bigint, 'boot-x')"),
        (error) => expectDenied(error, 'remote_app reconcile without schema usage'),
      );
    } finally {
      await inspect(async (client) => {
        await client.query(`grant usage on schema audit to ${app}`);
      });
    }
    // The barrier guard refuses a caller whose generation or boot identity does
    // not match the claimed control row: a guard refusal, not a privilege
    // denial — the EXECUTE grant exists.
    await assert.rejects(
      application.query("select audit.reconcile_unmatched_intents(0::bigint, 'audit-witness-probe')"),
      (error: unknown) => {
        const failure = error as { code?: string; message?: string };
        assert.ok(failure instanceof Error);
        assert.notEqual(failure.code, '42501', 'the EXECUTE grant exists; the barrier guard refuses the call');
        assert.match(failure.message ?? '', /reconciliation caller rejected/u);
        return true;
      },
    );
    // The restricted function is the one path the role holds, on the DDL's own grant.
    assert.equal(
      (await application.query<{ result: number }>("select audit.reconcile_unmatched_intents(1::bigint, 'boot-x') as result")).rows[0].result,
      0,
      'reconciliation runs for remote_app with no orphan intent',
    );
    await witness.inspect(async admin => {
      await admin.query(`insert into audit.events(event, count, payload, op_id, phase, broker_generation, boot_id)
        values ('sx-input-intent', 1, '{}', 'chat-a', 'intent', 0, 'old'),
               ('sx-permission-intent', 1, '{}', 'chat-b', 'intent', 0, 'old')`);
      const reconcile = "select audit.reconcile_unmatched_intents(1::bigint, 'boot-x') as result";
      assert.equal((await application.query(reconcile)).rows[0].result, 2);
      assert.equal((await application.query(reconcile)).rows[0].result, 0);
      const { rows } = await admin.query(`select op_id, payload->>'operation' as operation,
          payload->>'outcome' as outcome from audit.events
        where phase = 'outcome' and op_id in ('chat-a','chat-b') order by op_id`);
      assert.deepEqual(rows, [
        { op_id: 'chat-a', operation: 'sx-input-intent', outcome: 'uncertain' },
        { op_id: 'chat-b', operation: 'sx-permission-intent', outcome: 'uncertain' },
      ]);
    });
  } finally {
    await application.end();
  }
  assert.equal(await rowCount(), 5);
});

test('the sink reports readiness from its probe and caches it for ten seconds', async () => {
  let now = 1_000;
  const queries: string[] = [];
  // A recording pool proves a cache hit without a real sleep: the fake clock
  // advances past the window, and only an expired cache probes again.
  const readyRows = [{ has_table_privilege: true }];
  const sink = new AuditPgSink<BrokerReceipt>({
    now: () => now,
    pool: {
      query: async (text: string) => {
        queries.push(text);
        return { rows: readyRows, rowCount: 1 };
      },
    },
  });
  const probes = () => queries.filter((text) => text === auditReadinessProbeSql).length;

  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 1);
  // A hit at 9 999 ms reuses the cached promise: no second probe.
  now += 9_999;
  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 1);
  // At exactly 10 000 ms the window is over and the probe runs again.
  now += 1;
  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 2);
  now += 9_000;
  assert.equal(await sink.isReady(), true);
  assert.equal(probes(), 2);
  assert.equal(queries.filter((text) => text !== auditReadinessProbeSql).length, 0, 'readiness must not insert');

  // A revoked INSERT keeps connectivity but loses append capability: the probe
  // reports false even though select 1 would succeed.
  const revoked = new AuditPgSink<BrokerReceipt>({
    now: () => now,
    pool: {
      query: async (text: string) => {
        if (text === auditReadinessProbeSql) return { rows: [{ has_table_privilege: false }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    },
  });
  assert.equal(await revoked.isReady(), false, 'a revoked INSERT must not report ready');

  // A failed append fences readiness until a later append succeeds, even when
  // the privilege probe would succeed. The pool accepts the probe but refuses
  // the insert, so connectivity-only readiness would stay true.
  let inserts = 0;
  const failing = new AuditPgSink<BrokerReceipt>({
    now: () => now,
    pool: {
      query: async (text: string) => {
        queries.push(text);
        if (text === auditReadinessProbeSql) return { rows: readyRows, rowCount: 1 };
        inserts += 1;
        if (inserts === 1) throw new Error('audit append failed');
        return { rows: [], rowCount: 1 };
      },
    },
  });
  assert.equal(await failing.isReady(), true);
  assert.equal(probes(), 3);
  await assert.rejects(failing.append({ event: 'draining', count: 1 }), /Remote audit append failed/u);
  assert.equal(await failing.isReady(), false, 'a rejected append must fence readiness');
  assert.equal(probes(), 3, 'no synthetic probe may recover readiness');
  await failing.append({ event: 'draining', count: 1 });
  assert.equal(await failing.isReady(), true, 'a later success restores readiness');
  assert.equal(probes(), 4);

  const unreachable = new AuditPgSink<BrokerReceipt>({
    connectionString: 'postgres://' + writer + ':' + password + '@127.0.0.1:1/audit',
    now: () => now,
  });
  try {
    assert.equal(await unreachable.isReady(), false);
    await assert.rejects(unreachable.append({ event: 'draining', count: 1 }), /Remote audit append failed/u);
  } finally {
    await unreachable.close();
  }
});

test('the sink sanitizes append failures and fails closed without a pool or DSN', async () => {
  const dsnShaped = 'postgres://remote_audit_writer:' + password + '@db.example.org/audit';
  const leaky = new AuditPgSink<BrokerReceipt>({
    pool: {
      query: async (text: string) => {
        if (text === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
        throw new Error('password authentication failed for user remote_audit_writer: ' + dsnShaped);
      },
    },
  });
  await assert.rejects(leaky.append({ event: 'draining', count: 1 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Remote audit append failed');
    assert.ok(!(error as { cause?: unknown }).cause, 'the driver error must not be attached');
    assert.ok(!error.message.includes(dsnShaped));
    assert.ok(!error.message.includes(password));
    assert.ok(!error.message.includes('remote_audit_writer'));
    return true;
  });
  assert.equal(await leaky.isReady(), false, 'a failed append must fence readiness');

  assert.throws(() => new AuditPgSink<BrokerReceipt>({}),
    /exactly one of pool or connectionString/u);
  assert.throws(() => new AuditPgSink<BrokerReceipt>({
    connectionString: 'postgres://example',
    pool: { query: async () => ({ rows: [], rowCount: 0 }) },
  }), /exactly one of pool or connectionString/u);
  // An empty DSN counts as absent: an empty projected file must not reach
  // the driver as ambient defaults.
  assert.throws(() => new AuditPgSink<BrokerReceipt>({ connectionString: '' }),
    /exactly one of pool or connectionString/u);
});

test('the pool error listener logs a fixed label and a stalled query rejects', { skip }, async () => {
  await ensureDatabase();
  const messages: string[] = [];
  // The same pool configuration as the sink, held directly so the test can
  // subscribe to its events and prove the timeouts.
  const pool = new pg.Pool({
    connectionString: writerUrl(),
    max: 1,
    connectionTimeoutMillis: 2000,
    query_timeout: 5000,
    statement_timeout: 5000,
  });
  const sink = new AuditPgSink<BrokerReceipt>({ pool, log: (message) => messages.push(message) });
  try {
    // A stalled statement rejects within the configured timeout.
    const started = Date.now();
    await assert.rejects(pool.query('select pg_sleep(10)'), (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.ok(failure instanceof Error);
      assert.match(String(failure.code ?? failure.message), /57014|canceling statement|read timeout/u);
      return true;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4_000 && elapsed < 9_000, 'the query must be cancelled near 5 s, took ' + elapsed);

    // The client-side timeout ends the connection, so this opens a fresh idle
    // backend. Terminating it emits 'error' on the pool: the listener logs one
    // fixed line and the process does not throw. Nothing is read afterwards, so
    // no second backend is opened before the termination query runs.
    await pool.query('select 1');
    const terminated = await inspect(async (client) => client.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where usename = $1 and backend_type = 'client backend'
         and state <> 'active' and pid <> pg_backend_pid()`, [writer]));
    assert.equal(terminated.rowCount, 1, 'the sink must hold exactly one idle backend to terminate');
    for (let attempt = 0; attempt < 40 && messages.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(messages, ['Remote audit pool error']);
    for (const message of messages) {
      assert.ok(!message.includes(writerUrl()), 'the log leaked the DSN');
      assert.ok(!message.includes(password), 'the log leaked the credential');
    }
  } finally {
    await sink.close();
  }
});

test('the sink internal pool carries query and statement timeouts', () => {
  const sinkSource = readFileSync(new URL('../src/audit/pg-sink.ts', import.meta.url), 'utf8');
  // The stalled-insert bound lives on the sink's own pool, not only on the
  // pool a test injects: deleting either line must fail this test.
  assert.match(sinkSource, /query_timeout: queryTimeoutMs/u);
  assert.match(sinkSource, /statement_timeout: queryTimeoutMs/u);
  assert.match(sinkSource, /queryTimeoutMs = 5000/u);
});
