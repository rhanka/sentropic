import type { CanonicalChainRecord, CanonicalReadSelection, LifecycleEventRecord } from '@sentropic/comments';
import { decodePgJson, decodePgText, decodePgUtf8 } from '../storage/postgres/codec.js';
import { PgReadBatch } from '../storage/postgres/read-batch.js';
import { commentsPgValue } from './postgres-records.js';
import type { PgChain } from '../storage/postgres/effects.js';
import { quotePgIdentifier, type PgProjectionContext } from '../storage/postgres/protocol.js';
import { pgMapKey } from '../storage/postgres/roots.js';
import { commentsControlAddress } from './import-control.js';
import { listedHeads } from './listing-heads.js';
import { availableChains } from './listing-page.js';
import { canonicalRecordKey, chainIdentity, decodeRecord, invalid, validateRecordIdentity } from './storage-schema.js';
import { CommentsTransportError } from './transport-contracts.js';

const lifecycle = (record: CanonicalChainRecord): CanonicalReadSelection => {
  const kind = 'lifecycle-events' as const;
  if (record.kind === 'thread-structure-revision') return { kind, objectKind: 'thread', objectId: record.threadId };
  if (record.kind === 'annotation-revision') return { kind, objectKind: 'annotation', objectId: record.annotationId };
  if (record.kind === 'comment-revision') return { kind, objectKind: 'comment', objectId: record.commentId };
  return invalid('unexpected comments listing record');
};

const personal = (event: LifecycleEventRecord) => event.action === 'archive' && event.archiveKind === 'personal';

// Follow just the personal suffix, in one statement across all affected chains.
// As in readCommentsPgRecord, resolve the immutable record by hash, then verify
// its sequence against the captured chain. Never expose a personal event.
const predecessors = async (context: PgProjectionContext, events: readonly LifecycleEventRecord[]) => {
  const selections = new Map(events.map((event) => {
    const selection = eventSelection(event);
    return [chainIdentity(selection).key, selection];
  }));
  const chains = [...selections.keys()];
  const currentRoot = context.coverageRoot === undefined ? context.root : context.coverageRoot;
  const visible = await availableChains({ ...context, currentRoot }, chains);
  if (chains.some((chain) => !visible.has(chain)))
    throw new CommentsTransportError('denied', 'Required comments content is unavailable');
  const data = quotePgIdentifier(context.layout.dataSchema);
  const { scope } = commentsControlAddress(context);
  const result = await context.session.execute({
    text: `WITH RECURSIVE history(chain, template, remaining, next_hash, hash, encoded) AS (
      SELECT chain, template, remaining, previous, NULL::text, NULL::bytea
      FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[]) AS start(chain, template, remaining, previous)
      UNION ALL
      SELECT h.chain, h.template, h.remaining - 1,
        CASE WHEN event->>'action'='archive' AND event->>'archiveKind'='personal'
          THEN event->'link'->>'previousHash' END, h.next_hash, p.bytes
      FROM history h
      CROSS JOIN LATERAL (SELECT convert_from(${data}.map_get($1::bigint,
        replace(h.template, '__HASH__', h.next_hash)), 'UTF8')::jsonb AS ref OFFSET 0) r
      LEFT JOIN ${data}.payloads p ON p.scope_key=$2 AND p.id=r.ref->>'payload' AND NOT p.erased
      CROSS JOIN LATERAL (SELECT (convert_from(p.bytes,'UTF8')::json->>'data')::json AS event OFFSET 0) e
      WHERE h.remaining > 0 AND h.next_hash IS NOT NULL AND r.ref IS NOT NULL
    )
    SELECT chain, hash, encoded FROM history WHERE hash IS NOT NULL`,
    values: [context.root, scope, chains, chains.map((key) => pgMapKey('record', canonicalRecordKey(key, '__HASH__'))),
      events.map((event) => event.link.sequence - 1), events.map((event) => event.link.previousHash)],
  });
  const heads = result.rows.map((row) => {
    if (row.encoded === null) throw new CommentsTransportError('unavailable', 'Required canonical payload is unavailable');
    const encoded = decodePgJson<{ format: string; data: string }>(decodePgUtf8(row.encoded));
    if (encoded.format !== 'utf8') throw new CommentsTransportError('unavailable', 'Canonical encoding differs');
    const record = decodeRecord(encoded.data, decodePgText(row.hash));
    if (record.kind !== 'lifecycle-event') return invalid('invalid lifecycle predecessor');
    return { chainId: decodePgText(row.chain), headHash: record.hash, terminalSequence: record.link.sequence };
  });
  const previous = await listedHeads(context, heads);
  const shared = new Map<string, LifecycleEventRecord>();
  for (const [i, record] of previous.entries()) {
    if (record.kind !== 'lifecycle-event') return invalid('invalid lifecycle predecessor');
    const chain = heads[i]!.chainId;
    validateRecordIdentity(context.grant.scope, selections.get(chain)!, record);
    if (!personal(record)) shared.set(chain, record);
  }
  return shared;
};

const eventSelection = ({ objectKind, objectId }: LifecycleEventRecord): CanonicalReadSelection =>
  ({ kind: 'lifecycle-events', objectKind, objectId });

export const listedStates = async (context: PgProjectionContext, records: readonly CanonicalChainRecord[]) => {
  if (!records.length) return [];
  const data = quotePgIdentifier(context.layout.dataSchema);
  const selections = records.map(lifecycle);
  const chains = selections.map((selection) => chainIdentity(selection).key);
  const metadata = context.session instanceof PgReadBatch
    ? await Promise.all(chains.map((chain) => commentsPgValue<PgChain>(context, 'chain', chain)))
    : (await context.session.execute({
      text: `SELECT ord, ${data}.map_get($1::bigint, key) AS metadata
        FROM unnest($2::text[]) WITH ORDINALITY AS keys(key, ord) ORDER BY ord`,
      values: [context.root, chains.map((chain) => pgMapKey('chain', chain))],
    })).rows.map((row) => row.metadata === null ? null : decodePgJson<PgChain>(decodePgUtf8(row.metadata)));
  const heads = metadata.flatMap((metadata, i) => {
    if (!metadata) return [];
    return [{ chainId: chains[i]!, headHash: metadata.head, terminalSequence: metadata.count, selection: selections[i]! }];
  });
  const events = new Map<string, LifecycleEventRecord>();
  const pending: LifecycleEventRecord[] = [];
  for (const [i, event] of (await listedHeads(context, heads)).entries()) {
    if (event.kind !== 'lifecycle-event') return invalid('invalid lifecycle head');
    validateRecordIdentity(context.grant.scope, heads[i]!.selection, event);
    if (personal(event) && event.link.previousHash) pending.push(event);
    else events.set(heads[i]!.chainId, event);
  }
  if (pending.length)
    for (const [key, event] of await predecessors(context, pending)) events.set(key, event);
  return chains.map((chain) => {
    const event = events.get(chain);
    return { archived: event?.action === 'archive' && event.archiveKind === 'shared' };
  });
};
