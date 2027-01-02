import { quotePgIdentifier, type PgQueryContext } from '../storage/postgres/protocol.js';
import { decodePgJson, decodePgText, decodePgUtf8 } from '../storage/postgres/codec.js';
import { PgReadBatch } from '../storage/postgres/read-batch.js';
import { pgMapKey } from '../storage/postgres/roots.js';
import { PostgresStorageError } from '../storage/postgres/errors.js';

type Coverage = Pick<PgQueryContext, 'session' | 'layout' | 'currentRoot'>;

// Share the point reads with installed lifecycle visibility checks. Keep the
// listing walk's single-parent, depth and cycle rules for every starting chain.
const batchedCoverage = async (context: Coverage, chains: readonly string[]) => {
  const data = quotePgIdentifier(context.layout.dataSchema);
  const get = async (kind: string, node: string) => {
    const result = await context.session.execute({
      text: `SELECT ${data}.map_get($1::bigint, $2) AS value`,
      values: [context.currentRoot, pgMapKey(kind, node)],
    });
    return result.rows[0]!.value;
  };
  const visible = async (start: string) => {
    const seen = new Set<string>();
    let node = start;
    while (seen.size < 128 && !seen.has(node)) {
      seen.add(node);
      const [parents, barrier, disposed] = await Promise.all([
        get('parents', node), get('barrier', node), get('disposed', node),
      ]);
      const decoded = parents === null ? [] : decodePgJson<unknown>(decodePgUtf8(parents));
      if (!Array.isArray(decoded)) throw new PostgresStorageError('corruption');
      if (barrier !== null || disposed !== null) return false;
      if (!decoded.length) return true;
      if (decoded.length !== 1 || decoded[0] === null) return false;
      // Use PostgreSQL's exact JSONB text conversion for non-string nodes.
      if (typeof decoded[0] !== 'string') return null;
      node = decoded[0];
    }
    return false;
  };
  const seeds = [...new Set(chains)];
  const available = new Set<string>();
  const sqlSeeds: string[] = [];
  const walks = await Promise.allSettled(seeds.map(visible));
  for (const [index, walk] of walks.entries()) {
    if (walk.status === 'rejected') throw walk.reason;
    if (walk.value === null) sqlSeeds.push(seeds[index]!);
    else if (walk.value) available.add(seeds[index]!);
  }
  if (sqlSeeds.length) {
    for (const chain of await sqlCoverage(context, sqlSeeds)) available.add(chain);
  }
  return available;
};

// Discover each node once, even when several chains share an ancestor.
// Then walk from unblocked roots towards their children. Cycles and invalid
// parent lists have no path to such a root, and depth is counted per chain.
// All map lookups use the current root, including for retained cursors.
const sqlCoverage = async (context: Coverage, chains: readonly string[]) => {
  const data = quotePgIdentifier(context.layout.dataSchema);
  const result = await context.session.execute({
    text: `WITH RECURSIVE seeds AS (
      SELECT DISTINCT id FROM unnest($2::text[]) AS ids(id)
    ), coverage(pending, seen, edges, depth) AS (
      SELECT ids, ids, '{}'::jsonb, 0 FROM (SELECT array_agg(id) AS ids FROM seeds) s
      UNION ALL
      SELECT next.ids, c.seen || next.ids, next.edges, c.depth + 1
      FROM coverage c CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(DISTINCT parent) FILTER (
          WHERE parent IS NOT NULL AND NOT (parent = ANY(c.seen))), '{}'::text[]) AS ids,
          jsonb_object_agg(node, parents) AS edges
        FROM unnest(c.pending) AS nodes(node)
        CROSS JOIN LATERAL (SELECT coalesce(convert_from(${data}.map_get($1::bigint,
          '["parents",' || to_json(node)::text || ']'), 'UTF8')::jsonb, '[]'::jsonb) AS parents OFFSET 0) p
        CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_array_length(parents) = 1 THEN parents->>0 END AS parent) edge
      ) next
      WHERE c.depth < 128 AND cardinality(c.pending) > 0
    ), visible AS MATERIALIZED (
      SELECT node, jsonb_array_length(parents) = 0 AS terminal,
        CASE WHEN jsonb_array_length(parents) = 1 THEN parents->>0 END AS parent
      FROM coverage c CROSS JOIN LATERAL jsonb_each(c.edges) e(node, parents)
      WHERE ${data}.map_get($1::bigint, '["barrier",' || to_json(node)::text || ']') IS NULL
        AND ${data}.map_get($1::bigint, '["disposed",' || to_json(node)::text || ']') IS NULL
    ), available(node, depth) AS (
      SELECT node, 1 FROM visible WHERE terminal
      UNION ALL
      SELECT child.node, a.depth + 1 FROM available a JOIN visible child ON child.parent = a.node
      WHERE a.depth < 128
    )
    SELECT id AS chain FROM seeds JOIN available ON node = id`,
    values: [context.currentRoot, chains],
  });
  return new Set(result.rows.map((row) => decodePgText(row.chain)));
};

export const availableChains = async (context: Coverage, chains: readonly string[]) => {
  if (!chains.length) return new Set<string>();
  return context.session instanceof PgReadBatch ? batchedCoverage(context, chains) : sqlCoverage(context, chains);
};

// Count exactly the JSON envelope used for continuation, encoding each entry once.
export const pageBudget = (maxBytes: number) => {
  let used = Buffer.byteLength('{"records":[],"nextCursor":}');
  return (entry: unknown, cursor: string, count: number) => {
    used += Buffer.byteLength(JSON.stringify(entry)) + (count ? 1 : 0);
    return used + Buffer.byteLength(JSON.stringify(cursor)) <= maxBytes;
  };
};
