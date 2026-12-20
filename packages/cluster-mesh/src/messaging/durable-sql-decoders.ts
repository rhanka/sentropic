import type { MessageAckDisposition, MessageVisibilityLease } from './delivery-contracts.js';
import type { MeshMessage } from './message-contracts.js';
import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';

export interface DecodedMessageRow {
  readonly message: MeshMessage;
  readonly fingerprint: string;
  readonly mailboxIds: readonly string[];
  readonly bytes: number;
}

export interface DecodedDeliveryRow {
  readonly deliveryId: string;
  readonly mailboxId: string;
  readonly mailboxSequence: number;
  readonly messageId: string;
  readonly bytes: number;
  readonly deliveryAttempt: number;
  readonly lease?: MessageVisibilityLease;
  readonly leaseSubscriptionId?: string;
  readonly enqueuedAt: string;
  readonly expiresAt?: string;
}

export interface DecodedTombstoneRow {
  readonly deliveryId: string;
  readonly leaseId: string;
  readonly ackIdempotencyKey: string;
  readonly disposition: MessageAckDisposition;
  readonly mailboxId: string;
  readonly messageId: string;
  readonly ackedAtMs: number;
  readonly bytes: number;
}

export const asNumber = (value: unknown): number => Number(value);

export const decodeMessageRow = (row: Readonly<Record<string, unknown>>): DecodedMessageRow => ({
  message: JSON.parse(String(row['message_json'])) as MeshMessage,
  fingerprint: String(row['fingerprint']),
  mailboxIds: JSON.parse(String(row['mailbox_ids_json'])) as string[],
  bytes: asNumber(row['bytes']),
});

export const decodeDeliveryRow = (row: Readonly<Record<string, unknown>>): DecodedDeliveryRow => {
  const leaseId = row['lease_id'];
  const lease = leaseId === null || leaseId === undefined ? undefined : {
    leaseId: String(leaseId),
    ownerPrincipalId: String(row['lease_owner_principal_id']),
    acquiredAt: String(row['lease_acquired_at']),
    expiresAt: String(row['lease_expires_at']),
  };
  return {
    deliveryId: String(row['delivery_id']),
    mailboxId: String(row['mailbox_id']),
    mailboxSequence: asNumber(row['mailbox_sequence']),
    messageId: String(row['message_id']),
    bytes: asNumber(row['bytes']),
    deliveryAttempt: asNumber(row['delivery_attempt']),
    ...(lease === undefined ? {} : { lease }),
    ...(row['lease_subscription_id'] == null
      ? {} : { leaseSubscriptionId: String(row['lease_subscription_id']) }),
    enqueuedAt: String(row['enqueued_at']),
    ...(row['expires_at'] == null ? {} : { expiresAt: String(row['expires_at']) }),
  };
};

export const decodeTombstoneRow = (row: Readonly<Record<string, unknown>>): DecodedTombstoneRow => ({
  deliveryId: String(row['delivery_id']),
  leaseId: String(row['lease_id']),
  ackIdempotencyKey: String(row['ack_idempotency_key']),
  disposition: JSON.parse(String(row['disposition_json'])) as MessageAckDisposition,
  mailboxId: String(row['mailbox_id']),
  messageId: String(row['message_id']),
  ackedAtMs: asNumber(row['acked_at_ms']),
  bytes: asNumber(row['bytes']),
});

export const getTotalBytes = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
): Promise<number> => {
  const row = (await s.execute({
    text: `SELECT
      (SELECT COALESCE(SUM("bytes"), 0) FROM ${r.table('cm_msg_messages')}) +
      (SELECT COALESCE(SUM("bytes"), 0) FROM ${r.table('cm_msg_deliveries')}) +
      (SELECT COALESCE(SUM("bytes"), 0) FROM ${r.table('cm_msg_ack_tombstones')}) AS total`,
    values: [],
  })).rows[0];
  return asNumber(row?.['total'] ?? 0);
};

export const getMessageCount = async (
  r: MessagingSqlRunner,
  s: MessagingSqlSession,
): Promise<number> => {
  const row = (await s.execute({
    text: `SELECT COUNT(*) AS c FROM ${r.table('cm_msg_messages')}`,
    values: [],
  })).rows[0];
  return asNumber(row?.['c'] ?? 0);
};
