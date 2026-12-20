import { canonicalBytes, canonicalEqual, canonicalJson } from './canonical-json.js';
import type { AckMessageRequest, AckMessageResult } from './delivery-contracts.js';
import { TOMBSTONE_OVERHEAD_BYTES } from './local-model.js';
import { authorizeProduct, type ResolvedMessagingOptions } from './local-support.js';
import type { MessagingProductAuthorizationPort, MessagingProductResource } from './product-authorization.js';
import { validContext, validDisposition } from './validation.js';
import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';
import { DurableCleanupScheduler } from './durable-cleanup-scheduler.js';
import { isMailboxOwnerAllowed, removeDeliveryAndOrphan } from './durable-sql-cleanup.js';
import { asNumber, decodeDeliveryRow, decodeMessageRow, decodeTombstoneRow, getTotalBytes } from './durable-sql-decoders.js';

export class DurableAckOp {
  constructor(
    private readonly runner: MessagingSqlRunner,
    private readonly options: ResolvedMessagingOptions,
    private readonly authorization: MessagingProductAuthorizationPort,
    private readonly onSignal: () => void,
    private readonly cleanup: DurableCleanupScheduler = new DurableCleanupScheduler(),
  ) {}

  private nowMs(): number | null {
    const value = this.options.now().getTime();
    return Number.isFinite(value) ? value : null;
  }

  async ack(input: AckMessageRequest): Promise<AckMessageResult> {
    if (!validContext(input.context) || !input.deliveryId || !input.leaseId
      || !input.ackIdempotencyKey || !validDisposition(input.disposition)) {
      return { ok: false, reason: 'unavailable' };
    }
    const resource = await this.runner.run(true, (s) => this.findResource(s, input.deliveryId));
    if (!resource) return { ok: false, reason: 'delivery_not_found' };
    const ownerOk = await this.runner.run(true, (s) =>
      isMailboxOwnerAllowed(this.runner, s, resource.mailboxId, input.context.principalId));
    if (!ownerOk) return { ok: false, reason: 'forbidden' };
    const auth = await authorizeProduct(this.authorization, input.context, 'message:ack', resource);
    if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
    const result = await this.runner.run(false, (s) => this.mutate(s, input));
    if (result.ok || result.reason === 'lease_expired') this.onSignal();
    return result;
  }

  private async findResource(
    s: MessagingSqlSession, deliveryId: string,
  ): Promise<(MessagingProductResource & { readonly kind: 'delivery' }) | null> {
    for (const table of ['cm_msg_deliveries', 'cm_msg_ack_tombstones'] as const) {
      const row = (await s.execute({
        text: `SELECT "mailbox_id","message_id" FROM ${this.runner.table(table)} WHERE "delivery_id" = $1`,
        values: [deliveryId],
      })).rows[0];
      if (row) return { kind: 'delivery', mailboxId: String(row['mailbox_id']), messageId: String(row['message_id']), deliveryId };
    }
    return null;
  }

  private async mutate(s: MessagingSqlSession, input: AckMessageRequest): Promise<AckMessageResult> {
    const nowMs = this.nowMs();
    if (nowMs === null) return { ok: false, reason: 'unavailable' };
    const r = this.runner;
    await this.cleanup.maybeRun(r, s, nowMs, this.options.ackTombstoneTtlMs);
    const tombRow = (await s.execute({
      text: `SELECT * FROM ${r.table('cm_msg_ack_tombstones')} WHERE "delivery_id" = $1`, values: [input.deliveryId],
    })).rows[0];
    if (tombRow) {
      const tomb = decodeTombstoneRow(tombRow);
      if (tomb.ackedAtMs <= nowMs - this.options.ackTombstoneTtlMs) {
        await s.execute({
          text: `DELETE FROM ${r.table('cm_msg_ack_tombstones')} WHERE "delivery_id" = $1`,
          values: [input.deliveryId],
        });
        return { ok: false, reason: 'delivery_not_found' };
      }
      return tomb.leaseId === input.leaseId && tomb.ackIdempotencyKey === input.ackIdempotencyKey
        && canonicalEqual(tomb.disposition, input.disposition)
        ? { ok: true, outcome: 'idempotent_replay' } : { ok: false, reason: 'ack_conflict' };
    }
    const delRow = (await s.execute({
      text: `SELECT * FROM ${r.table('cm_msg_deliveries')} WHERE "delivery_id" = $1`, values: [input.deliveryId],
    })).rows[0];
    if (!delRow) return { ok: false, reason: 'delivery_not_found' };
    const delivery = decodeDeliveryRow(delRow);
    if (!(await isMailboxOwnerAllowed(r, s, delivery.mailboxId, input.context.principalId))) return { ok: false, reason: 'forbidden' };
    if (!delivery.lease || delivery.lease.leaseId !== input.leaseId || delivery.lease.ownerPrincipalId !== input.context.principalId) {
      return { ok: false, reason: 'lease_mismatch' };
    }
    const msgRow = (await s.execute({
      text: `SELECT "fingerprint","mailbox_ids_json","message_json","bytes" FROM ${r.table('cm_msg_messages')} WHERE "message_id" = $1`,
      values: [delivery.messageId],
    })).rows[0];
    if (Date.parse(delivery.lease.expiresAt) <= nowMs) {
      await s.execute({
        text: `UPDATE ${r.table('cm_msg_deliveries')} SET "lease_id"=NULL,"lease_owner_principal_id"=NULL,"lease_acquired_at"=NULL,"lease_expires_at"=NULL,"lease_subscription_id"=NULL WHERE "delivery_id"=$1`,
        values: [delivery.deliveryId],
      });
      if (delivery.expiresAt && Date.parse(delivery.expiresAt) <= nowMs) {
        await removeDeliveryAndOrphan(r, s, delivery.deliveryId, delivery.messageId);
        await s.execute({ text: `UPDATE ${r.table('cm_msg_mailboxes')} SET "expired_since_last_pop"="expired_since_last_pop"+1 WHERE "mailbox_id"=$1`, values: [delivery.mailboxId] });
      }
      return { ok: false, reason: 'lease_expired' };
    }
    if (!msgRow) return { ok: false, reason: 'ack_conflict' };
    const message = decodeMessageRow(msgRow);
    const commandRef = message.message.actuation?.commandRef;
    if (input.disposition.kind === 'actuation' && (commandRef === undefined || input.disposition.commandRef !== commandRef)) {
      return { ok: false, reason: 'ack_conflict' };
    }
    const tombBytes = TOMBSTONE_OVERHEAD_BYTES + canonicalBytes({ leaseId: input.leaseId, ackIdempotencyKey: input.ackIdempotencyKey, disposition: input.disposition });
    const countRow = (await s.execute({ text: `SELECT COUNT(*) AS c FROM ${r.table('cm_msg_ack_tombstones')}`, values: [] })).rows[0];
    const excess = Math.max(0, asNumber(countRow?.['c'] ?? 0) - this.options.maxAckTombstones + 1);
    const refRow = (await s.execute({ text: `SELECT COUNT(*) AS c FROM ${r.table('cm_msg_deliveries')} WHERE "message_id"=$1`, values: [delivery.messageId] })).rows[0];
    const freed = delivery.bytes + (asNumber(refRow?.['c'] ?? 0) === 1 ? message.bytes : 0);
    if ((await getTotalBytes(r, s)) - freed + tombBytes > this.options.maxBytes) return { ok: false, reason: 'unavailable' };
    if (excess > 0) {
      const oldest = (await s.execute({ text: `SELECT "delivery_id" FROM ${r.table('cm_msg_ack_tombstones')} ORDER BY "acked_at_ms" ASC,"delivery_id" ASC LIMIT $1`, values: [excess] })).rows;
      for (const row of oldest) await s.execute({ text: `DELETE FROM ${r.table('cm_msg_ack_tombstones')} WHERE "delivery_id"=$1`, values: [String(row['delivery_id'])] });
    }
    await removeDeliveryAndOrphan(r, s, delivery.deliveryId, delivery.messageId);
    const isQuarantined = input.disposition.kind === 'quarantined' ? 1 : 0;
    await s.execute({
      text: `INSERT INTO ${r.table('cm_msg_ack_tombstones')} ("delivery_id","lease_id","ack_idempotency_key","disposition_json","mailbox_id","message_id","acked_at_ms","bytes","is_quarantined") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      values: [delivery.deliveryId, input.leaseId, input.ackIdempotencyKey, canonicalJson(input.disposition), delivery.mailboxId, delivery.messageId, nowMs, tombBytes, isQuarantined],
    });
    if (isQuarantined === 1) {
      await s.execute({ text: `UPDATE ${r.table('cm_msg_mailboxes')} SET "quarantined_count"="quarantined_count"+1 WHERE "mailbox_id"=$1`, values: [delivery.mailboxId] });
    }
    return { ok: true, outcome: 'acked' };
  }
}
