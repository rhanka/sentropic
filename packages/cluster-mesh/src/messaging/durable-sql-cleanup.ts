import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';
import { asNumber } from './durable-sql-decoders.js';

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

export const pruneExpiredTombstones = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  nowMs: number,
  ttlMs: number,
): Promise<void> => {
  await s.execute({
    text: `DELETE FROM ${r.table('cm_msg_ack_tombstones')} WHERE "acked_at_ms" <= $1`,
    values: [nowMs - ttlMs],
  });
};

export const cleanupDurableState = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
  nowMs: number,
  ttlMs: number,
): Promise<void> => {
  await pruneExpiredTombstones(r, s, nowMs, ttlMs);
  const rows = (await s.execute({
    text: `SELECT "delivery_id","mailbox_id","message_id","lease_expires_at","expires_at"
      FROM ${r.table('cm_msg_deliveries')}
      WHERE "lease_expires_at" IS NOT NULL OR "expires_at" IS NOT NULL`,
    values: [],
  })).rows;
  for (const row of rows) {
    const deliveryId = String(row['delivery_id']);
    const leaseExp = row['lease_expires_at'] == null ? null : Date.parse(String(row['lease_expires_at']));
    const msgExp = row['expires_at'] == null ? null : Date.parse(String(row['expires_at']));
    let hasLease = leaseExp !== null;
    if (leaseExp !== null && leaseExp <= nowMs) {
      await s.execute({
        text: `UPDATE ${r.table('cm_msg_deliveries')}
          SET "lease_id" = NULL, "lease_owner_principal_id" = NULL,
              "lease_acquired_at" = NULL, "lease_expires_at" = NULL, "lease_subscription_id" = NULL
          WHERE "delivery_id" = $1`,
        values: [deliveryId],
      });
      hasLease = false;
    }
    if (!hasLease && msgExp !== null && msgExp <= nowMs) {
      const removed = await removeDeliveryAndOrphan(r, s, deliveryId, String(row['message_id']));
      if (removed) {
        await s.execute({
          text: `UPDATE ${r.table('cm_msg_mailboxes')}
            SET "expired_since_last_pop" = "expired_since_last_pop" + 1
            WHERE "mailbox_id" = $1`,
          values: [String(row['mailbox_id'])],
        });
      }
    }
  }
};
