import type { SecurityStore, Strike } from './contract.js';

type Value = string | number;
type Row = Readonly<Record<string, unknown>>;

/** The slice of the host PostgreSQL session the store needs. Each call commits by itself, in READ COMMITTED (the default of PostgreSQL). */
export interface SecurityPgExecutor {
  execute(statement: { readonly text: string; readonly values: readonly Value[] }): Promise<{ readonly rows: readonly Row[] }>;
}

export interface SecurityPostgresOptions {
  readonly executor: SecurityPgExecutor;
  /** Schema that holds the tables of assets/storage/postgres/security. */
  readonly schema: string;
}

const time = (value: unknown): string => new Date(value as string | Date).toISOString();
const timeOrNull = (value: unknown): string | null => (value == null ? null : time(value));
const strikeOf = (row: Row): Strike => ({
  at: time(row.at), ref: String(row.ref),
  reasons: (typeof row.reasons === 'string' ? JSON.parse(row.reasons) : row.reasons) as Strike['reasons'],
  liftedAt: timeOrNull(row.lifted_at), cancelledAt: timeOrNull(row.cancelled_at),
});

/** PostgreSQL store. Install 001-security.sql before use. Every time is that of the PostgreSQL server. */
export const createPostgresSecurityStore = ({ executor, schema }: SecurityPostgresOptions): SecurityStore => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('security: invalid schema');
  const counts = `${schema}.security_counts`;
  const strikes = `${schema}.security_strikes`;
  const run = async (text: string, values: readonly Value[]): Promise<readonly Row[]> =>
    (await executor.execute({ text, values })).rows;

  // EXCLUDED holds the time of this call. The row is locked before WHERE reads it, so calls made together are counted one by one.
  const newMinute = "EXCLUDED.minute_start >= c.minute_start + interval '1 minute'";
  const newDay = "EXCLUDED.day_start >= c.day_start + interval '24 hours'";
  const countText =
    `INSERT INTO ${counts} AS c (app, account, action, minute_start, minute_used, day_start, day_used)` +
    ' SELECT $1::text, $2::text, $3::text, clock.called, 1, clock.called, 1 FROM clock_timestamp() AS clock(called)' +
    ' ON CONFLICT (app, account, action) DO UPDATE SET' +
    ` minute_start = CASE WHEN ${newMinute} THEN EXCLUDED.minute_start ELSE c.minute_start END,` +
    ` minute_used = CASE WHEN ${newMinute} THEN 1 ELSE c.minute_used + 1 END,` +
    ` day_start = CASE WHEN ${newDay} THEN EXCLUDED.day_start ELSE c.day_start END,` +
    ` day_used = CASE WHEN ${newDay} THEN 1 ELSE c.day_used + 1 END` +
    ` WHERE (c.minute_used < $4::integer OR ${newMinute}) AND (c.day_used < $5::integer OR ${newDay})` +
    ' RETURNING c.app';

  return Object.freeze<SecurityStore>({
    async count({ app, account, action }, { perMinute, perDay }) {
      if ((await run(countText, [app, account, action, perMinute, perDay])).length > 0) return null;
      const [row] = await run(
        `SELECT clock_timestamp() AS now, minute_start, minute_used, day_start, day_used FROM ${counts}` +
        ' WHERE app = $1 AND account = $2 AND action = $3', [app, account, action]);
      return {
        now: time(row!.now), minuteStart: time(row!.minute_start), minuteUsed: Number(row!.minute_used),
        dayStart: time(row!.day_start), dayUsed: Number(row!.day_used),
      };
    },
    async addStrike({ app, account }, { ref, reasons }) {
      await run(`INSERT INTO ${strikes} (app, account, ref, reasons) VALUES ($1, $2, $3, $4::jsonb)`,
        [app, account, ref, JSON.stringify(reasons)]);
    },
    // The time comes even when the account has no strike.
    async strikes({ app, account }) {
      const rows = await run(
        `SELECT clock.now, s.* FROM (SELECT clock_timestamp() AS now) clock LEFT JOIN ${strikes} s` +
        ' ON s.app = $1 AND s.account = $2 ORDER BY s.at, s.id', [app, account]);
      return { now: time(rows[0]!.now), strikes: rows.filter((row) => row.id != null).map(strikeOf) };
    },
    async cancel({ app, account }, ref, by) {
      await run(`UPDATE ${strikes} SET cancelled_at = clock_timestamp(), cancelled_by = $4` +
        ' WHERE app = $1 AND account = $2 AND ref = $3 AND cancelled_at IS NULL', [app, account, ref, by]);
    },
    async lift({ app, account }, since, by) {
      await run(`UPDATE ${strikes} SET lifted_at = clock_timestamp(), lifted_by = $4` +
        ' WHERE app = $1 AND account = $2 AND at >= $3::timestamptz AND lifted_at IS NULL AND cancelled_at IS NULL', [app, account, since, by]);
    },
  });
};
