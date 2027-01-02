import { AsyncLocalStorage } from 'node:async_hooks';
import type { InjectedPgDriver, PgSession, SqlStatement } from '../../src/storage/postgres/protocol.js';

export const baselineSql = (data: string) => `WITH RECURSIVE coverage(chain, node, depth) AS (
      SELECT id, id, 1 FROM unnest($2::text[]) AS ids(id)
      UNION ALL
      SELECT c.chain, CASE WHEN jsonb_array_length(parents) = 1 THEN parents->>0 END, c.depth + 1
      FROM coverage c CROSS JOIN LATERAL (SELECT convert_from(
        ${data}.map_get($1::bigint, '["parents",' || to_json(c.node)::text || ']'), 'UTF8')::jsonb AS parents OFFSET 0) p
      WHERE c.depth <= 128 AND jsonb_array_length(parents) > 0
    )
    SELECT chain FROM coverage GROUP BY chain
    HAVING count(*) <= 128 AND count(*) = count(DISTINCT node)
      AND bool_and(${data}.map_get($1::bigint, '["barrier",' || to_json(node)::text || ']') IS NULL
        AND ${data}.map_get($1::bigint, '["disposed",' || to_json(node)::text || ']') IS NULL)`;

const enableTracking = (session: PgSession) =>
  session.execute({ text: "SET LOCAL track_functions = 'pl'", values: [] });

const calls = async (session: PgSession, schema: string) => {
  const result = await session.execute({
    text: 'SELECT calls FROM pg_stat_xact_user_functions WHERE funcname=$1 AND schemaname=$2',
    values: ['map_get', schema],
  });
  return Number(result.rows[0]?.calls ?? 0);
};

const caller = new AsyncLocalStorage<string>();
export const fromCoverageCaller = <T>(name: string, run: () => T) => caller.run(name, run);

const statementName = ({ text, values }: SqlStatement) => {
  if (text.startsWith('(SELECT ') && text.includes(' AS batch_slot'))
    return 'batch: ' + statementName({ text: text.slice(text.indexOf('FROM (') + 6), values });
  if (text.includes('.map_get(root, key)') && Array.isArray(values[1])) {
    const kinds = [...new Set(values[1].map((key: string) => JSON.parse(key)[0]))].sort();
    return 'batch map_get ' + kinds.join(' + ');
  }
  if (text.includes(' AS value') && text.includes('.map_get(') && typeof values[1] === 'string')
    return 'map_get ' + JSON.parse(values[1])[0];
  if (text.includes('set_config(')) return 'transaction settings';
  if (text.includes('.grants WHERE')) return 'grant check';
  if (text.includes('.scopes WHERE')) return 'capture root';
  if (text.includes('.comments_authority')) return 'projected authority';
  if (text.startsWith('WITH RECURSIVE seeds')) return 'coverage';
  if (text.startsWith('WITH heads AS')) return 'thread order';
  if (text.startsWith('WITH refs AS')) return 'listed heads';
  if (text.startsWith('SELECT ord,')) return 'lifecycle chain metadata';
  if (text.includes('.comments_resources')) return 'resource headers';
  return text.split('\n')[0];
};

export const watchCoveragePage = (driver: InjectedPgDriver, schema: string) => {
  const transaction = driver.transaction.bind(driver);
  const oldSql = baselineSql(`"${schema}"`);
  return async <T>(before: boolean, tracked: boolean, read: () => Promise<T>) => {
    let sql = 0;
    let mapGet = 0;
    const breakdown: Record<string, Record<string, number>> = {};
    const coverage: SqlStatement[] = [];
    driver.transaction = (options, run) => transaction(options, async (session) => {
      if (tracked) await enableTracking(session);
      // A pooled backend may still have function stats from its previous page.
      const initialCalls = tracked ? await calls(session, schema) : 0;
      const result = await run({ execute(statement) {
        sql++;
        const byStatement = breakdown[caller.getStore() ?? 'context'] ??= {};
        const name = statementName(statement);
        byStatement[name] = (byStatement[name] ?? 0) + 1;
        if (!statement.text.startsWith('WITH RECURSIVE seeds AS (')) return session.execute(statement);
        const query = before ? { ...statement, text: oldSql } : statement;
        coverage.push(query);
        return session.execute(query);
      } });
      if (tracked) {
        const transactionCalls = await calls(session, schema);
        mapGet += transactionCalls - initialCalls;
      }
      return result;
    });
    try {
      const start = performance.now();
      const page = await read();
      return { page, ms: performance.now() - start, sql, mapGet, coverage, breakdown };
    } finally {
      driver.transaction = transaction;
    }
  };
};

export const explainCoverage = async (session: PgSession, schema: string, statements: SqlStatement[]) => {
  await enableTracking(session);
  const initialCalls = await calls(session, schema);
  let ms = 0;
  const samples: string[][] = [];
  for (const [i, statement] of statements.entries()) {
    const result = await session.execute({ ...statement, text: 'EXPLAIN (ANALYZE, BUFFERS) ' + statement.text });
    const lines = result.rows.map((row) => String(row['QUERY PLAN']));
    ms += Number(lines.at(-1)?.match(/Execution Time: ([\d.]+)/)?.[1]);
    if (i < 2) samples.push(lines);
  }
  return { coverageMs: Number(ms.toFixed(2)), coverageMapGet: await calls(session, schema) - initialCalls, samples };
};

export const coverageDepths = async (session: PgSession, schema: string, statements: SqlStatement[]) => {
  const oldSql = baselineSql(`"${schema}"`);
  const text = oldSql.slice(0, oldSql.indexOf('SELECT chain FROM coverage')) +
    'SELECT depth, count(*)::int AS nodes FROM coverage GROUP BY depth ORDER BY depth';
  const counts = new Map<number, number>();
  for (const { values } of statements) {
    const result = await session.execute({ text, values });
    for (const row of result.rows) {
      const depth = Number(row.depth);
      counts.set(depth, (counts.get(depth) ?? 0) + Number(row.nodes));
    }
  }
  return Object.fromEntries(counts);
};
