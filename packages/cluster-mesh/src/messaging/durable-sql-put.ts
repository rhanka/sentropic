import { canonicalJson } from './canonical-json.js';
import {
  DELIVERY_OVERHEAD_BYTES,
  type PreparedPut,
  type PutMutationResult,
} from './local-model.js';
import type { ResolvedMessagingOptions } from './local-support.js';
import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';
import { asNumber, getMessageCount, getTotalBytes } from './durable-sql-decoders.js';
import { ensureMailbox } from './durable-sql-cleanup.js';

export type DurablePutMutation = PutMutationResult | {
  readonly error: 'idempotency_conflict' | 'capacity_exhausted' | 'unavailable';
};

export const resolveStoredExpiresAt = (
  enqueuedAt: string,
  requestedExpiresAt: string | undefined,
  retentionMs?: number,
): string | null => {
  if (retentionMs === undefined) return requestedExpiresAt ?? null;
  const enqueuedMs = Date.parse(enqueuedAt);
  if (!Number.isFinite(enqueuedMs)) return requestedExpiresAt ?? null;
  const ceilingIso = new Date(enqueuedMs + retentionMs).toISOString();
  if (requestedExpiresAt === undefined) return ceilingIso;
  return Date.parse(requestedExpiresAt) < enqueuedMs + retentionMs ? requestedExpiresAt : ceilingIso;
};

export const mutateDurablePut = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  options: ResolvedMessagingOptions,
  prepared: PreparedPut,
  registrationId: string | null = null,
  retentionMs?: number,
): Promise<DurablePutMutation> => {
  const existing = (await s.execute({
    text: `SELECT "message_id","fingerprint","mailbox_ids_json" FROM ${r.table('cm_msg_messages')}
      WHERE "idempotency_scope" = $1`,
    values: [prepared.idempotencyScope],
  })).rows[0];
  if (existing) {
    return String(existing['fingerprint']) === prepared.fingerprint
      ? {
          outcome: 'idempotent_replay',
          messageId: String(existing['message_id']),
          mailboxIds: JSON.parse(String(existing['mailbox_ids_json'])) as string[],
        }
      : { error: 'idempotency_conflict' };
  }
  const msgCount = await getMessageCount(r, s);
  const bytes = await getTotalBytes(r, s);
  if (msgCount >= options.maxMessages
    || bytes + prepared.messageBytes + prepared.deliveryBytes > options.maxBytes) {
    return { error: 'capacity_exhausted' };
  }
  const msgExists = (await s.execute({
    text: `SELECT 1 AS ok FROM ${r.table('cm_msg_messages')} WHERE "message_id" = $1`,
    values: [prepared.message.messageId],
  })).rows[0];
  if (msgExists) return { error: 'capacity_exhausted' };

  const allocated: Array<{ deliveryId: string; mailboxId: string; sequence: number }> = [];
  const seen = new Set<string>();
  for (const [index, mailboxId] of prepared.mailboxIds.entries()) {
    await ensureMailbox(r, s, mailboxId);
    const mb = (await s.execute({
      text: `SELECT "next_sequence" FROM ${r.table('cm_msg_mailboxes')} WHERE "mailbox_id" = $1`,
      values: [mailboxId],
    })).rows[0];
    const seq = asNumber(mb?.['next_sequence'] ?? 1);
    if (!Number.isSafeInteger(seq)) return { error: 'unavailable' };
    const deliveryId = prepared.deliveryIds[index];
    if (!deliveryId || seen.has(deliveryId)) return { error: 'unavailable' };
    const delExists = (await s.execute({
      text: `SELECT 1 AS ok FROM ${r.table('cm_msg_deliveries')} WHERE "delivery_id" = $1`,
      values: [deliveryId],
    })).rows[0];
    if (delExists) return { error: 'unavailable' };
    seen.add(deliveryId);
    allocated.push({ deliveryId, mailboxId, sequence: seq });
  }

  const storedExpiresAt = resolveStoredExpiresAt(
    prepared.message.enqueuedAt,
    prepared.message.expiresAt,
    retentionMs,
  );
  await s.execute({
    text: `INSERT INTO ${r.table('cm_msg_messages')}
      ("message_id","idempotency_scope","producer_principal_id","destination_kind","destination_id",
       "fingerprint","mailbox_ids_json","message_json","bytes","enqueued_at","expires_at","registration_id")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    values: [
      prepared.message.messageId, prepared.idempotencyScope, prepared.producerPrincipalId,
      prepared.message.destination.kind,
      prepared.message.destination.kind === 'mailbox'
        ? prepared.message.destination.mailboxId : prepared.message.destination.topicId,
      prepared.fingerprint, JSON.stringify(prepared.mailboxIds), canonicalJson(prepared.message),
      prepared.messageBytes, prepared.message.enqueuedAt, storedExpiresAt,
      registrationId,
    ],
  });

  for (const item of allocated) {
    const delBytes = DELIVERY_OVERHEAD_BYTES
      + Buffer.byteLength(item.mailboxId, 'utf8') + Buffer.byteLength(item.deliveryId, 'utf8');
    await s.execute({
      text: `UPDATE ${r.table('cm_msg_mailboxes')} SET "next_sequence" = $2 WHERE "mailbox_id" = $1`,
      values: [item.mailboxId, item.sequence + 1],
    });
    await s.execute({
      text: `INSERT INTO ${r.table('cm_msg_deliveries')}
        ("delivery_id","mailbox_id","mailbox_sequence","message_id","bytes","delivery_attempt",
         "lease_id","lease_owner_principal_id","lease_acquired_at","lease_expires_at",
         "lease_subscription_id","enqueued_at","expires_at")
        VALUES ($1,$2,$3,$4,$5,0,NULL,NULL,NULL,NULL,NULL,$6,$7)`,
      values: [
        item.deliveryId, item.mailboxId, item.sequence, prepared.message.messageId,
        delBytes, prepared.message.enqueuedAt, storedExpiresAt,
      ],
    });
  }
  return { outcome: 'accepted', messageId: prepared.message.messageId, mailboxIds: prepared.mailboxIds };
};
