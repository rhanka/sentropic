import type { DomainRecord, DomainsStore } from './contract.js';

type Value = string | number | boolean | null;

/** The slice of the host PostgreSQL session the store needs. Each call commits by itself, in READ COMMITTED (the default of PostgreSQL). */
export interface DomainsPgExecutor {
  execute(statement: { readonly text: string; readonly values: readonly Value[] }): Promise<{
    readonly rows: readonly Readonly<Record<string, unknown>>[];
  }>;
}

export interface DomainsPostgresOptions {
  readonly executor: DomainsPgExecutor;
  /** Schema that holds the table of assets/storage/postgres/domains. */
  readonly schema: string;
}

/** What `save` writes, in the order of `changing`. */
const CHANGING = [
  ['state', 'text'], ['problem', 'text'], ['seen', 'jsonb'], ['certificate_until', 'timestamptz'], ['proved_at', 'timestamptz'],
  ['checked_at', 'timestamptz'], ['next_check_at', 'timestamptz'], ['problem_since', 'timestamptz'], ['ended_at', 'timestamptz'],
  ['end_reason', 'text'],
] as const;
const COLUMNS = [
  ...CHANGING, ['id', 'uuid'], ['scope', 'text'], ['name', 'text'], ['account_id', 'text'], ['target', 'text'], ['label', 'text'],
  ['created_at', 'timestamptz'],
] as const;

const changing = (record: DomainRecord): Value[] => [
  record.state, record.problem, JSON.stringify(record.seen), record.certificateUntil, record.provedAt,
  record.checkedAt, record.nextCheckAt, record.problemSince, record.endedAt, record.endReason,
];

const fromRow = (row: Readonly<Record<string, unknown>>): DomainRecord => {
  const text = (column: string) => (row[column] == null ? null : String(row[column]));
  const time = (column: string) => (row[column] == null ? null : new Date(row[column] as string | Date).toISOString());
  return Object.freeze({
    id: String(row.id), scope: String(row.scope), name: String(row.name), accountId: String(row.account_id),
    target: String(row.target), label: String(row.label),
    state: String(row.state) as DomainRecord['state'], problem: text('problem') as DomainRecord['problem'],
    seen: (typeof row.seen === 'string' ? JSON.parse(row.seen) : row.seen) as DomainRecord['seen'],
    certificateUntil: time('certificate_until'), provedAt: time('proved_at'), checkedAt: time('checked_at'),
    nextCheckAt: time('next_check_at'), problemSince: time('problem_since'), createdAt: time('created_at')!,
    endedAt: time('ended_at'), endReason: text('end_reason') as DomainRecord['endReason'],
  });
};

/** PostgreSQL store. Install 001-domains.sql before use. */
export const createPostgresDomainsStore = ({ executor, schema }: DomainsPostgresOptions): DomainsStore => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('domains: invalid schema');
  const table = `${schema}.domains`;
  const run = async (text: string, values: readonly Value[]): Promise<readonly DomainRecord[]> =>
    (await executor.execute({ text, values })).rows.map(fromRow);

  // `me` locks the record, only when nobody changed it. `gone` ends the present holder of a newly proved name.
  // The last UPDATE counts `gone` first, so that the holder has left when the new one comes in.
  const saveText =
    `WITH me AS (SELECT * FROM ${table} WHERE id = $11::uuid AND ended_at IS NULL AND state = $12::text` +
    ' AND proved_at IS NOT DISTINCT FROM $13::timestamptz AND checked_at IS NOT DISTINCT FROM $14::timestamptz' +
    ' AND problem_since IS NOT DISTINCT FROM $15::timestamptz AND certificate_until IS NOT DISTINCT FROM $16::timestamptz FOR UPDATE),' +
    ` gone AS (UPDATE ${table} d SET state = 'ended', next_check_at = NULL, ended_at = $5::timestamptz, end_reason = 'moved'` +
    ' FROM me WHERE $5::timestamptz IS NOT NULL AND me.proved_at IS NULL' +
    ' AND d.name = me.name AND d.proved_at IS NOT NULL AND d.ended_at IS NULL RETURNING d.id)' +
    ` UPDATE ${table} d SET ${CHANGING.map(([name, type], index) => `${name} = $${index + 1}::${type}`).join(', ')}` +
    ' FROM me WHERE d.id = me.id AND (SELECT count(*) FROM gone) >= 0 RETURNING d.*';

  return Object.freeze<DomainsStore>({
    // `domains_has_room` locks the account until this statement commits, then counts.
    async insert(record, { maxDomains, maxRequests, since }) {
      const { rows } = await executor.execute({
        text: `WITH room AS MATERIALIZED (SELECT ${schema}.domains_has_room($12, $14, $18::timestamptz, $19::integer, $20::integer) AS free),` +
          ` added AS (INSERT INTO ${table} (${COLUMNS.map(([name]) => name).join(', ')})` +
          ` SELECT ${COLUMNS.map(([, type], index) => `$${index + 1}::${type}`).join(', ')} FROM room WHERE free` +
          ' ON CONFLICT DO NOTHING RETURNING id) SELECT free, EXISTS (SELECT FROM added) AS added FROM room',
        values: [...changing(record), record.id, record.scope, record.name, record.accountId, record.target, record.label,
          record.createdAt, since, maxDomains, maxRequests],
      });
      if (!rows[0]!.free) return 'limit_exceeded';
      return rows[0]!.added ? 'added' : 'in_the_way';
    },
    get: async (id) => (await run(`SELECT * FROM ${table} WHERE id = $1::uuid`, [id]))[0] ?? null,
    listAccount: (accountId, endedAfter) => run(
      `SELECT * FROM (SELECT DISTINCT ON (scope, name) * FROM ${table}` +
      ' WHERE account_id = $1 AND (ended_at IS NULL OR ended_at > $2::timestamptz)' +
      ' ORDER BY scope, name, ended_at DESC NULLS FIRST) last ORDER BY name COLLATE "C"', [accountId, endedAfter]),
    listDue: (scope, now, limit) => run(
      `SELECT * FROM ${table} WHERE scope = $1 AND ended_at IS NULL` +
      " AND (next_check_at <= $2::timestamptz OR next_check_at > $2::timestamptz + interval '24 hours')" +
      ' ORDER BY next_check_at LIMIT $3', [scope, now, limit]),
    listHeld: (scope) => run(
      `SELECT * FROM ${table} WHERE scope = $1 AND proved_at IS NOT NULL AND ended_at IS NULL ORDER BY name COLLATE "C"`, [scope]),
    async save(previous, next) {
      try {
        const rows = await run(saveText, [...changing(next), previous.id, previous.state, previous.provedAt, previous.checkedAt,
          previous.problemSince, previous.certificateUntil]);
        return rows[0] ?? null;
      } catch (error) {
        // Another account proved the name at the same moment.
        if ((error as { code?: unknown }).code === '23505') return null;
        throw error;
      }
    },
    end: ({ scope, target, only }, reason, now) => run(
      `WITH gone AS (UPDATE ${table} SET state = 'ended', next_check_at = NULL, end_reason = $3, ended_at = $4::timestamptz` +
      ' WHERE scope = $1 AND target = $2 AND ended_at IS NULL' +
      ' AND ($5::text IS NULL OR (account_id = $5 AND name = $6::text)) RETURNING *)' +
      ' SELECT * FROM gone ORDER BY name COLLATE "C"',
      [scope, target, reason, now, only?.accountId ?? null, only?.name ?? null]),
  });
};
