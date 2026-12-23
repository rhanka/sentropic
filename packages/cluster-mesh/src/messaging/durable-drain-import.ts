import { nativeIdempotencyKey } from './canonical-json.js';
import { sameFence } from './drain-fence-operation.js';
import type { PreparedPut } from './local-model.js';
import type { ResolvedMessagingOptions } from './local-support.js';
import { validateNativeBatch } from './native-batch-validation.js';
import type { NativeDrainCoordinatorPort, NativeDrainCursor, NativeDrainFence, NativeDrainImportResult } from './native-drain-contracts.js';
import type { PutMessageRequest, PutMessageResult } from './message-contracts.js';
import { sameCursor, validContext } from './validation.js';
import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';
import { asNumber, getMessageCount, getTotalBytes } from './durable-sql-decoders.js';
import { DurableCleanupScheduler } from './durable-cleanup-scheduler.js';
import { mutateDurablePut } from './durable-sql-put.js';
import { readDurableDrain, type DurableDrainRow } from './durable-drain-fence.js';

type NativeImportFailure = Extract<NativeDrainImportResult, { ok: false }>['reason'];
type PreparePut = (input: PutMessageRequest) => Promise<
  | { readonly ok: true; readonly prepared: PreparedPut }
  | { readonly ok: false; readonly reason: Extract<PutMessageResult, { ok: false }>['reason'] }
>;

const checkFence = (
  drain: DurableDrainRow | null, fence: NativeDrainFence, nowMs: number,
  expectedCursor: NativeDrainCursor | null, sourceEpoch: string,
): NativeImportFailure | null => {
  if (!drain?.fence || !sameFence(drain.fence, fence)) return 'fenced';
  if (Date.parse(drain.fence.expiresAt) <= nowMs) return 'lease_expired';
  if (!sameCursor(drain.cursor, expectedCursor)) return 'cursor_conflict';
  if (drain.sourceEpoch && drain.sourceEpoch !== sourceEpoch) return 'source_epoch_changed';
  return null;
};

export const importDurableBatch = async (
  deps: {
    readonly runner: MessagingSqlRunner; readonly options: ResolvedMessagingOptions;
    readonly preparePut: PreparePut; readonly onSignal: () => void;
    readonly retentionMs?: number; readonly cleanup?: DurableCleanupScheduler;
  },
  input: Parameters<NativeDrainCoordinatorPort['importBatch']>[0],
): Promise<NativeDrainImportResult> => {
  const { runner, options, preparePut, onSignal, retentionMs } = deps;
  const cleanup = deps.cleanup ?? new DurableCleanupScheduler();
  const nowMs = (): number | null => { const v = options.now().getTime(); return Number.isFinite(v) ? v : null; };
  if (!validContext(input.context)) return { ok: false, reason: 'forbidden' };
  const preCheck = await runner.run(true, async (s) => {
    const now = nowMs();
    if (now === null) return 'unavailable' as const;
    return checkFence(await readDurableDrain(runner, s, input.fence.sourceId), input.fence, now, input.expectedCursor, input.batch.sourceEpoch);
  });
  if (preCheck !== null) return { ok: false, reason: preCheck };
  if (!validateNativeBatch(input)) return { ok: false, reason: 'invalid_batch' };

  const prepared: PreparedPut[] = [];
  for (const record of input.batch.records) {
    const result = await preparePut({
      context: input.context, destination: record.destination,
      idempotencyKey: nativeIdempotencyKey({ sourceId: input.batch.sourceId, sourceEpoch: input.batch.sourceEpoch, nativeMessageId: record.nativeMessageId }),
      payload: record.payload,
      ...(record.actuation === undefined ? {} : { actuation: record.actuation }),
      ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
      ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    });
    if (!result.ok) {
      const reason = result.reason === 'forbidden' ? 'forbidden' : result.reason === 'capacity_exhausted' ? 'capacity_exhausted' : result.reason === 'unavailable' ? 'unavailable' : 'invalid_batch';
      return { ok: false, reason };
    }
    prepared.push(result.prepared);
  }

  return runner.run(false, async (s) => {
    const now = nowMs();
    if (now === null) return { ok: false, reason: 'unavailable' } as const;
    const fenceErr = checkFence(await readDurableDrain(runner, s, input.fence.sourceId), input.fence, now, input.expectedCursor, input.batch.sourceEpoch);
    if (fenceErr !== null) return { ok: false, reason: fenceErr } as const;
    const cleaned = await cleanup.maybeRun(runner, s, now, options.ackTombstoneTtlMs);
    let preflight = await preflightDurableBatch(runner, s, options, prepared);
    if (preflight === 'capacity_exhausted' && cleaned === null) {
      await cleanup.maybeRun(runner, s, now, options.ackTombstoneTtlMs, true);
      preflight = await preflightDurableBatch(runner, s, options, prepared);
    }
    if (preflight !== null) return { ok: false, reason: preflight } as const;
    let imported = 0;
    for (const item of prepared) {
      const res = await mutateDurablePut(runner, s, options, item, null, retentionMs);
      if ('error' in res) return { ok: false, reason: 'unavailable' } as const;
      if (res.outcome === 'accepted') imported += 1;
    }
    const nextCursor = input.batch.nextCursor;
    await s.execute({
      text: `UPDATE ${runner.table('cm_msg_drains')} SET "cursor_json"=$2,"source_epoch"=$3 WHERE "source_id"=$1`,
      values: [input.fence.sourceId, nextCursor === null ? null : JSON.stringify(nextCursor), input.batch.sourceEpoch],
    });
    onSignal();
    return { ok: true, outcome: input.batch.exhausted ? 'exhausted' : imported === 0 ? 'idempotent_replay' : 'advanced', imported, cursor: nextCursor } as const;
  });
};

const preflightDurableBatch = async (
  r: MessagingSqlRunner, s: MessagingSqlSession, options: ResolvedMessagingOptions, prepared: readonly PreparedPut[],
): Promise<'invalid_batch' | 'capacity_exhausted' | 'unavailable' | null> => {
  let addedMessages = 0; let addedBytes = 0;
  const scopes = new Set<string>(); const messageIds = new Set<string>();
  const deliveryIds = new Set<string>(); const mailboxAdds = new Map<string, number>();
  for (const item of prepared) {
    if (scopes.has(item.idempotencyScope)) return 'invalid_batch';
    scopes.add(item.idempotencyScope);
    const existing = (await s.execute({ text: `SELECT "fingerprint" FROM ${r.table('cm_msg_messages')} WHERE "idempotency_scope"=$1`, values: [item.idempotencyScope] })).rows[0];
    if (existing) { if (String(existing['fingerprint']) !== item.fingerprint) return 'invalid_batch'; continue; }
    if (messageIds.has(item.message.messageId) || (await s.execute({ text: `SELECT 1 AS ok FROM ${r.table('cm_msg_messages')} WHERE "message_id"=$1`, values: [item.message.messageId] })).rows[0]) return 'unavailable';
    messageIds.add(item.message.messageId);
    addedMessages += 1; addedBytes += item.messageBytes + item.deliveryBytes;
    for (const deliveryId of item.deliveryIds) {
      if (deliveryIds.has(deliveryId) || (await s.execute({ text: `SELECT 1 AS ok FROM ${r.table('cm_msg_deliveries')} WHERE "delivery_id"=$1`, values: [deliveryId] })).rows[0]) return 'unavailable';
      deliveryIds.add(deliveryId);
    }
    for (const mailboxId of item.mailboxIds) mailboxAdds.set(mailboxId, (mailboxAdds.get(mailboxId) ?? 0) + 1);
  }
  if ((await getMessageCount(r, s)) + addedMessages > options.maxMessages || (await getTotalBytes(r, s)) + addedBytes > options.maxBytes) return 'capacity_exhausted';
  for (const [mailboxId, added] of mailboxAdds) {
    const row = (await s.execute({ text: `SELECT "next_sequence" FROM ${r.table('cm_msg_mailboxes')} WHERE "mailbox_id"=$1`, values: [mailboxId] })).rows[0];
    if (!Number.isSafeInteger(asNumber(row?.['next_sequence'] ?? 1) + added)) return 'unavailable';
  }
  return null;
};
