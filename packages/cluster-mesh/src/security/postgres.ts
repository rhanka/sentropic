import type { SecurityStore, StoredStrike } from './contract.js';

type Value = string | number;
type Row = Readonly<Record<string, unknown>>;
const stepArray = (minutes: readonly number[]): string => `{${minutes.join(',')}}`;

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
const reasonsOf = (value: unknown): StoredStrike['reasons'] =>
  (typeof value === 'string' ? JSON.parse(value) : value) as StoredStrike['reasons'];
const strikeOf = (row: Row): StoredStrike => ({
  id: String(row.id), at: time(row.at), ref: String(row.ref),
  reasons: reasonsOf(row.reasons),
  liftedAt: timeOrNull(row.lifted_at), cancelledAt: timeOrNull(row.cancelled_at),
});

/** PostgreSQL store. Install 001-security.sql before use. Every time is that of the PostgreSQL server. */
export const createPostgresSecurityStore = ({ executor, schema }: SecurityPostgresOptions): SecurityStore => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('security: invalid schema');
  const strikes = `"${schema}".security_strikes`;
  const lock = `"${schema}".security_lock`;
  const run = async (text: string, values: readonly Value[]): Promise<readonly Row[]> =>
    (await executor.execute({ text, values })).rows;

  return Object.freeze<SecurityStore>({
    async count({ app, account, action }, { perMinute, perDay }, { stepsMinutes, rememberHours }) {
      const [row] = await run(`SELECT * FROM "${schema}".security_count($1, $2, $3, $4, $5, $6::integer[], $7)`,
        [app, account, action, perMinute, perDay, stepArray(stepsMinutes), rememberHours]);
      const now = time(row!.now_at);
      if (row!.admitted === true) return { admitted: true, now };
      if (row!.reasons != null) {
        return { admitted: false, suspension: { now, until: timeOrNull(row!.ends_at), reasons: reasonsOf(row!.reasons) } };
      }
      const used = {
        now, minuteStart: time(row!.minute_start), minuteUsed: Number(row!.minute_used),
        dayStart: time(row!.day_start), dayUsed: Number(row!.day_used),
      };
      return { admitted: false, used };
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
      [app, account, stepArray(stepsMinutes), rememberHours]);
      return {
        now: time(row!.now),
        last: row!.id == null ? undefined : {
          end: row!.ends_at == null ? Infinity : Date.parse(time(row!.ends_at)),
          step: Number(row!.step), strike: strikeOf(row!), through: String(row!.through),
        },
      };
    },
    async cancel({ app, account }, ref, by, { stepsMinutes, rememberHours }) {
      await run(`SELECT "${schema}".security_cancel($1, $2, $3, $4, $5::integer[], $6::integer)`,
        [app, account, ref, by, stepArray(stepsMinutes), rememberHours]);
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
