import type { SecurityStore, StoredStrike } from './contract.js';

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
const strikeOf = (row: Row): StoredStrike => ({
  id: String(row.id), at: time(row.at), ref: String(row.ref),
  reasons: (typeof row.reasons === 'string' ? JSON.parse(row.reasons) : row.reasons) as StoredStrike['reasons'],
  liftedAt: timeOrNull(row.lifted_at), cancelledAt: timeOrNull(row.cancelled_at),
});

/** PostgreSQL store. Install 001-security.sql before use. Every time is that of the PostgreSQL server. */
export const createPostgresSecurityStore = ({ executor, schema }: SecurityPostgresOptions): SecurityStore => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('security: invalid schema');
  const counts = `"${schema}".security_counts`;
  const strikes = `"${schema}".security_strikes`;
  const lock = `"${schema}".security_lock`;
  const run = async (text: string, values: readonly Value[]): Promise<readonly Row[]> =>
    (await executor.execute({ text, values })).rows;

  // The conflict row is locked before deciding. RETURNING sees that decision even when the row was
  // inserted by a concurrent call after this statement's snapshot, or when neither count changes.
  const newMinute = "EXCLUDED.minute_start >= c.minute_start + interval '1 minute'";
  const newDay = "EXCLUDED.day_start >= c.day_start + interval '24 hours'";
  const admitted = `EXCLUDED.admitted AND (c.minute_used < (SELECT per_minute FROM request) OR ${newMinute})` +
    ` AND (c.day_used < (SELECT per_day FROM request) OR ${newDay})`;
  const countText = `
    WITH request AS MATERIALIZED (
      SELECT $1::text AS app, $2::text AS account, $3::text AS action,
             $4::integer AS per_minute, $5::integer AS per_day, clock_timestamp() AS now
    ), attempt AS (
      INSERT INTO ${counts} AS c (app, account, action, minute_start, minute_used, day_start, day_used, admitted)
      SELECT app, account, action, now, allowed::integer, now, allowed::integer, allowed
      FROM request CROSS JOIN LATERAL (SELECT per_minute > 0 AND per_day > 0 AS allowed) initial
      WHERE true
      ON CONFLICT (app, account, action) DO UPDATE SET
        admitted = ${admitted},
        minute_start = CASE WHEN (${admitted}) AND ${newMinute} THEN EXCLUDED.minute_start ELSE c.minute_start END,
        minute_used = CASE WHEN ${admitted} THEN CASE WHEN ${newMinute} THEN 1 ELSE c.minute_used + 1 END ELSE c.minute_used END,
        day_start = CASE WHEN (${admitted}) AND ${newDay} THEN EXCLUDED.day_start ELSE c.day_start END,
        day_used = CASE WHEN ${admitted} THEN CASE WHEN ${newDay} THEN 1 ELSE c.day_used + 1 END ELSE c.day_used END
      RETURNING c.admitted, c.minute_start, c.minute_used, c.day_start, c.day_used
    )
    SELECT attempt.*, request.now FROM attempt CROSS JOIN request`;

  return Object.freeze<SecurityStore>({
    async count({ app, account, action }, { perMinute, perDay }) {
      const [row] = await run(countText, [app, account, action, perMinute, perDay]);
      if (row!.admitted === true) return null;
      return {
        now: time(row!.now), minuteStart: time(row!.minute_start), minuteUsed: Number(row!.minute_used),
        dayStart: time(row!.day_start), dayUsed: Number(row!.day_used),
      };
    },
    async addStrike({ app, account }, { ref, reasons }) {
      await run(`WITH request AS (SELECT $1::text AS app, $2::text AS account)
        INSERT INTO ${strikes} (app, account, ref, reasons, at)
        SELECT request.app, request.account, $3, $4::jsonb, date_trunc('milliseconds', clock_timestamp()) FROM request
        CROSS JOIN LATERAL ${lock}(request.app, request.account)`,
        [app, account, ref, JSON.stringify(reasons)]);
    },
    // The time comes even when the account has no strike.
    async strikes({ app, account }) {
      const rows = await run(
        `SELECT clock.now, s.* FROM (SELECT clock_timestamp() AS now) clock LEFT JOIN ${strikes} s` +
        ' ON s.app = $1 AND s.account = $2 ORDER BY s.at, s.id', [app, account]);
      return { now: time(rows[0]!.now), strikes: rows.filter((row) => row.id != null).map(strikeOf) };
    },
    async readSuspension({ app, account }, { stepsMinutes, rememberHours }) {
      const [row] = await run(`
        WITH request AS MATERIALIZED (
          SELECT $1::text AS app, $2::text AS account, $3::integer[] AS steps, $4::integer AS remember,
                 date_trunc('milliseconds', clock_timestamp()) AS now
        )
        SELECT request.now, state.step, NULLIF(state.ends_at, 'infinity') AS ends_at, s.*,
          CASE WHEN s.id IS NOT NULL THEN (
            SELECT max(id) FROM ${strikes} WHERE app = request.app AND account = request.account AND cancelled_at IS NULL
          ) END AS through
        FROM request LEFT JOIN LATERAL "${schema}".security_last_strike(
          request.app, request.account, request.steps, request.remember, request.now
        ) AS state ON true LEFT JOIN ${strikes} AS s ON s.id = state.strike_id`,
      [app, account, `{${stepsMinutes.join(',')}}`, rememberHours]);
      return {
        now: time(row!.now),
        last: row!.id == null ? undefined : {
          end: row!.ends_at == null ? Infinity : Date.parse(time(row!.ends_at)),
          step: Number(row!.step), strike: strikeOf(row!), through: String(row!.through),
        },
      };
    },
    async cancel({ app, account }, ref, by) {
      await run(`WITH request AS (SELECT $1::text AS app, $2::text AS account, $3::text AS ref, $4::text AS operated_by)
        UPDATE ${strikes} AS s SET cancelled_at = clock_timestamp(), cancelled_by = request.operated_by
        FROM request WHERE s.app = request.app AND s.account = request.account
          AND s.ref = request.ref AND s.cancelled_at IS NULL`, [app, account, ref, by]);
    },
    async lift({ app, account }, { from, through }, by) {
      await run(`WITH request AS MATERIALIZED (
        SELECT $1::text AS app, $2::text AS account, $3::bigint AS from_id, $4::bigint AS through_id, $5::text AS operated_by
      ), guarded AS MATERIALIZED (
        SELECT request.*, date_trunc('milliseconds', clock_timestamp()) AS now
        FROM request CROSS JOIN LATERAL ${lock}(request.app, request.account)
      )
      UPDATE ${strikes} AS s SET lifted_at = guarded.now, lifted_by = guarded.operated_by
      FROM guarded JOIN ${strikes} AS first ON first.id = guarded.from_id
        AND first.app = guarded.app AND first.account = guarded.account
      WHERE s.app = guarded.app AND s.account = guarded.account
        AND (s.at, s.id) >= (first.at, first.id) AND s.id <= guarded.through_id
        AND s.lifted_at IS NULL AND s.cancelled_at IS NULL`, [app, account, from.id, through, by]);
    },
  });
};
