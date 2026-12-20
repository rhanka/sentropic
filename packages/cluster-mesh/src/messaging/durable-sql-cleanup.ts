import {
  DEFAULT_CLEANUP_BATCH_SIZE,
  type MessagingSqlRunner,
  type MessagingSqlSession,
} from './durable-contracts.js';
import { asNumber } from './durable-sql-decoders.js';

export interface CleanupDurableResult {
  readonly cleanedTombstones: number;
  readonly releasedLeases: number;
  readonly expiredDeliveries: number;
}

export interface CleanupDurableOptions {
  readonly limit?: number;
  readonly mailboxId?: string;
}

const placeholders = (count: number, start = 1): string =>
  Array.from({ length: count }, (_v, i) => `$${start + i}`).join(',');

export const ensureMailbox = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  mailboxId: string,
): Promise<void> => {
  await s.execute({
    text: `INSERT INTO ${r.table('cm_msg_mailboxes')}
      ("mailbox_id","next_sequence","owner_principal_id","expired_since_last_pop","quarantined_count")
      VALUES ($1, 1, NULL, 0, 0) ON CONFLICT ("mailbox_id") DO NOTHING`,
    values: [mailboxId],
  });
};

export const isMailboxOwnerAllowed = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  mailboxId: string,
  principalId: string,
): Promise<boolean> => {
  const row = (await s.execute({
    text: `SELECT "owner_principal_id" FROM ${r.table('cm_msg_mailboxes')} WHERE "mailbox_id" = $1`,
    values: [mailboxId],
  })).rows[0];
  const owner = row?.['owner_principal_id'];
  return owner === null || owner === undefined || String(owner) === principalId;
};

export const removeDeliveryAndOrphan = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  deliveryId: string,
  messageId: string,
): Promise<boolean> => {
  const del = await s.execute({
    text: `DELETE FROM ${r.table('cm_msg_deliveries')} WHERE "delivery_id" = $1`,
    values: [deliveryId],
  });
  if ((del.rowCount ?? 0) === 0) return false;
  const remaining = (await s.execute({
    text: `SELECT COUNT(*) AS c FROM ${r.table('cm_msg_deliveries')} WHERE "message_id" = $1`,
    values: [messageId],
  })).rows[0];
  if (asNumber(remaining?.['c'] ?? 0) === 0) {
    await s.execute({
      text: `DELETE FROM ${r.table('cm_msg_messages')} WHERE "message_id" = $1`,
      values: [messageId],
    });
  }
  return true;
};

export const deleteOrphanMessages = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  messageIds: readonly string[],
  batchSize = DEFAULT_CLEANUP_BATCH_SIZE,
): Promise<number> => {
  const unique = [...new Set(messageIds)];
  let deleted = 0;
  for (let i = 0; i < unique.length; i += batchSize) {
    const chunk = unique.slice(i, i + batchSize);
    const res = await s.execute({
      text: `DELETE FROM ${r.table('cm_msg_messages')}
        WHERE "message_id" IN (${placeholders(chunk.length)})
          AND NOT EXISTS (
            SELECT 1 FROM ${r.table('cm_msg_deliveries')}
            WHERE ${r.table('cm_msg_deliveries')}."message_id" = ${r.table('cm_msg_messages')}."message_id"
          )`,
      values: chunk,
    });
    deleted += res.rowCount ?? 0;
  }
  return deleted;
};

export const pruneExpiredTombstones = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  nowMs: number,
  ttlMs: number,
  limit = DEFAULT_CLEANUP_BATCH_SIZE,
): Promise<number> => {
  const res = await s.execute({
    text: `DELETE FROM ${r.table('cm_msg_ack_tombstones')}
      WHERE "delivery_id" IN (
        SELECT "delivery_id" FROM ${r.table('cm_msg_ack_tombstones')}
        WHERE "acked_at_ms" <= $1
        ORDER BY "acked_at_ms" ASC, "delivery_id" ASC
        LIMIT $2
      )`,
    values: [nowMs - ttlMs, limit],
  });
  return res.rowCount ?? 0;
};

export const cleanupDurableState = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  nowMs: number,
  ttlMs: number,
  options: CleanupDurableOptions = {},
): Promise<CleanupDurableResult> => {
  const limit = options.limit ?? DEFAULT_CLEANUP_BATCH_SIZE;
  const nowIso = new Date(nowMs).toISOString();
  const cleanedTombstones = await pruneExpiredTombstones(r, s, nowMs, ttlMs, limit);
  const mailboxFilter = options.mailboxId !== undefined ? ` AND "mailbox_id" = $3` : '';
  const baseValues = options.mailboxId !== undefined ? [nowIso, limit, options.mailboxId] : [nowIso, limit];

  const leaseRes = await s.execute({
    text: `UPDATE ${r.table('cm_msg_deliveries')}
      SET "lease_id" = NULL, "lease_owner_principal_id" = NULL,
          "lease_acquired_at" = NULL, "lease_expires_at" = NULL, "lease_subscription_id" = NULL
      WHERE "delivery_id" IN (
        SELECT "delivery_id" FROM ${r.table('cm_msg_deliveries')}
        WHERE "lease_expires_at" IS NOT NULL AND "lease_expires_at" <= $1${mailboxFilter}
        ORDER BY "lease_expires_at" ASC, "delivery_id" ASC
        LIMIT $2
      )`,
    values: baseValues,
  });
  const releasedLeases = leaseRes.rowCount ?? 0;

  const expiredRows = (await s.execute({
    text: `SELECT "delivery_id","mailbox_id","message_id"
      FROM ${r.table('cm_msg_deliveries')}
      WHERE "lease_expires_at" IS NULL AND "expires_at" IS NOT NULL AND "expires_at" <= $1${mailboxFilter}
      ORDER BY "expires_at" ASC, "delivery_id" ASC
      LIMIT $2`,
    values: baseValues,
  })).rows;
  if (expiredRows.length === 0) {
    return { cleanedTombstones, releasedLeases, expiredDeliveries: 0 };
  }
  const deliveryIds = expiredRows.map((row) => String(row['delivery_id']));
  const messageIds = expiredRows.map((row) => String(row['message_id']));
  const byMailbox = new Map<string, number>();
  for (const row of expiredRows) {
    const mb = String(row['mailbox_id']);
    byMailbox.set(mb, (byMailbox.get(mb) ?? 0) + 1);
  }
  const delRes = await s.execute({
    text: `DELETE FROM ${r.table('cm_msg_deliveries')}
      WHERE "delivery_id" IN (${placeholders(deliveryIds.length)})`,
    values: deliveryIds,
  });
  await deleteOrphanMessages(r, s, messageIds, limit);
  for (const [mailboxId, count] of byMailbox) {
    await s.execute({
      text: `UPDATE ${r.table('cm_msg_mailboxes')}
        SET "expired_since_last_pop" = "expired_since_last_pop" + $2
        WHERE "mailbox_id" = $1`,
      values: [mailboxId, count],
    });
  }
  return {
    cleanedTombstones,
    releasedLeases,
    expiredDeliveries: delRes.rowCount ?? 0,
  };
};
