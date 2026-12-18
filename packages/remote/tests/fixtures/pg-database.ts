import { randomBytes } from 'node:crypto';
import pg from 'pg';

/**
 * Private PostgreSQL 17 database for one DB test file.
 *
 * `make test-remote-db` starts one container and exports REMOTE_DB_SERVER_URL
 * for the superuser; each test file then creates its own database, so the
 * schemas, tables and temp probes of two files never share one catalog. Cluster
 * roles live outside a database, hence the per-database role suffix: every name
 * this fixture hands out is prefixed with the database name, so two files can
 * create, alter and drop "the same" roles without touching each other.
 *
 * Nothing here guesses at privileges: the roles are created as superuser and
 * the tests prove the grants themselves.
 */

/**
 * The superuser DSN of the container. REMOTE_DB_SERVER_URL wins over
 * DATABASE_URL so a leftover database URL cannot pin two files to one database.
 */
export const serverUrl = process.env.REMOTE_DB_SERVER_URL ?? process.env.DATABASE_URL;

/** Passed straight to `node:test`: a string skips, false runs. */
export const skip = serverUrl ? false : 'needs REMOTE_DB_SERVER_URL (run make test-remote-db)';

/** The password of every role a DB test file creates. */
export const password = 'remote-witness';

/** A DSN that logs in as `role` on this file's private database. */
export type RoleUrl = (role: string) => string;

export interface WitnessDatabase {
  /** This file's private database, e.g. `remote_audit_wpg_1a2b3c4d`. */
  readonly name: string;
  /** Prefix of every cluster role this file may create. */
  readonly rolePrefix: string;
  /** Login role name for `suffix`, e.g. `remote_app`. */
  readonly role: (suffix: string) => string;
  /** Maximum length of a suffix (PostgreSQL truncates identifiers at 63 bytes). */
  readonly suffixLimit: number;
  /** Superuser DSN on this file's database. */
  readonly adminUrl: string;
  /** Superuser DSN on the `postgres` maintenance database. */
  readonly maintenanceUrl: string;
  readonly urlFor: RoleUrl;
  /** Runs `run` with a superuser client that is closed afterwards. */
  readonly inspect: <T>(run: (client: pg.Client) => Promise<T>) => Promise<T>;
  /** Creates `role` as a login role with this file's password, if absent. */
  readonly ensureLoginRole: (role: string) => Promise<void>;
  /** Creates `role` as a NOLOGIN owner role, if absent. */
  readonly ensureOwnerRole: (role: string) => Promise<void>;
  /**
   * Drops `role`: the objects it owns first, then its grants, then the role
   * itself. Idempotent, so teardown never masks a test failure.
   */
  readonly dropRole: (role: string) => Promise<void>;
}

/** Quotes an identifier for the DDL a test cannot parameterize. */
const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;

async function withClient<T>(url: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/**
 * Creates this file's database and returns the handle. Call it once, at module
 * scope; the returned calls are only valid during that file's run.
 */
export async function createWitnessDatabase(prefix: string): Promise<WitnessDatabase> {
  if (!serverUrl) throw new Error('createWitnessDatabase needs REMOTE_DB_SERVER_URL');
  const name = `${prefix}_${randomBytes(4).toString('hex')}`;
  const rolePrefix = `${name}_`;
  // PostgreSQL truncates identifiers at 63 bytes; leave room for the prefix.
  const suffixLimit = 63 - rolePrefix.length;
  const maintenance = new URL(serverUrl);
  maintenance.pathname = '/postgres';
  const database = new URL(serverUrl);
  database.pathname = `/${name}`;

  await withClient(maintenance.href, async (client) => {
    await client.query(`create database ${quoteIdentifier(name)}`);
  });

  const inspect = <T,>(run: (client: pg.Client) => Promise<T>) =>
    withClient<T>(database.href, run);
  const admin = <T,>(run: (client: pg.Client) => Promise<T>) =>
    withClient<T>(maintenance.href, run);

  const role = (suffix: string): string => {
    if (!suffix || suffix.length > suffixLimit) {
      throw new Error(`role suffix '${suffix}' must be 1..${suffixLimit} bytes`);
    }
    return `${rolePrefix}${suffix}`;
  };

  const ensureRole = async (target: string, login: boolean): Promise<void> => {
    await admin(async (client) => {
      const { rowCount } = await client.query('select 1 from pg_roles where rolname = $1', [target]);
      if (rowCount) return;
      const ddl = login
        ? `create role ${quoteIdentifier(target)} login password '${password}'`
        : `create role ${quoteIdentifier(target)} nologin`;
      await client.query(ddl);
    });
  };

  // `drop owned by` and `drop role` apply to the current database only, so both
  // run on this file's database; the role check reads the cluster catalog.
  const dropRole = async (target: string): Promise<void> => {
    const exists = async (): Promise<boolean> => admin(async (client) => {
      const { rowCount } = await client.query('select 1 from pg_roles where rolname = $1', [target]);
      return Boolean(rowCount);
    });
    if (!(await exists())) return;
    await inspect(async (client) => {
      const quoted = quoteIdentifier(target);
      // Objects the role owns: reassigning them would hand its tables to a
      // superuser and hide a leak, so they are dropped with it.
      await client.query(`drop owned by ${quoted} cascade`);
      // Privileges the role holds on objects it does not own, and anything it
      // holds in a database this fixture never created.
      await client.query(`revoke all privileges on database ${quoteIdentifier(name)} from ${quoted}`);
    });
    await admin(async (client) => {
      await client.query(`drop role if exists ${quoteIdentifier(target)}`);
    });
  };

  return {
    name,
    rolePrefix,
    role,
    suffixLimit,
    adminUrl: database.href,
    maintenanceUrl: maintenance.href,
    urlFor(roleName: string) {
      const url = new URL(database.href);
      url.username = roleName;
      url.password = password;
      return url.href;
    },
    inspect,
    ensureLoginRole: (target) => ensureRole(target, true),
    ensureOwnerRole: (target) => ensureRole(target, false),
    dropRole,
  };
}

/** Drops a file's database and every role it created. Idempotent. */
export async function dropWitnessDatabase(witness: WitnessDatabase): Promise<void> {
  await witness.inspect(async (client) => {
    const { rows } = await client.query<{ rolname: string }>(
      'select rolname from pg_roles where rolname like $1',
      [`${witness.rolePrefix}%`],
    );
    for (const { rolname } of rows) await witness.dropRole(rolname);
  });
  await witness.inspect(async (client) => {
    for (const schema of ['audit', 'remote']) {
      await client.query(`drop schema if exists ${quoteIdentifier(schema)} cascade`);
    }
  });
  await withClient(witness.maintenanceUrl, async (client) => {
    // WITH (FORCE) terminates a backend a failed test left behind, so a broken
    // run still cleans up after itself.
    await client.query(`drop database if exists ${quoteIdentifier(witness.name)} with (force)`);
  });
}

/**
 * Names a role this file creates. Long enough to be unique across files, short
 * enough that PostgreSQL keeps it whole.
 */
export function uniqueRole(witness: WitnessDatabase, base: string): string {
  return witness.role(`${base}_${randomBytes(3).toString('hex')}`);
}
