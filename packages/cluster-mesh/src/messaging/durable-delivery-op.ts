import type { MessageDelivery, PopMessageRequest, PopMessageResult } from './delivery-contracts.js';
import type { ClaimResult, VisibleCandidate } from './delivery-operation.js';
import { authorizeProduct, duration, type ResolvedMessagingOptions } from './local-support.js';
import type { MessagingProductAuthorizationPort } from './product-authorization.js';
import { validContext } from './validation.js';
import type { MessagingSqlRunner, MessagingSqlSession } from './durable-contracts.js';
import { DurableCleanupScheduler } from './durable-cleanup-scheduler.js';
import { isMailboxOwnerAllowed } from './durable-sql-cleanup.js';
import { asNumber, decodeDeliveryRow, decodeMessageRow, type DecodedDeliveryRow } from './durable-sql-decoders.js';

const DELIVERY_COLS = `"delivery_id","mailbox_id","mailbox_sequence","message_id","bytes",
  "delivery_attempt","lease_id","lease_owner_principal_id","lease_acquired_at",
  "lease_expires_at","lease_subscription_id","enqueued_at","expires_at"`;

export class DurableDeliveryOp {
  constructor(
    private readonly runner: MessagingSqlRunner,
    private readonly options: ResolvedMessagingOptions,
    private readonly authorization: MessagingProductAuthorizationPort,
    private readonly cleanup: DurableCleanupScheduler = new DurableCleanupScheduler(),
  ) {}

  private nowMs(): number | null {
    const value = this.options.now().getTime();
    return Number.isFinite(value) ? value : null;
  }

  async pop(input: PopMessageRequest): Promise<PopMessageResult> {
    const timeoutMs = duration(input.visibilityTimeoutMs, this.options.defaultVisibilityTimeoutMs, this.options.maxVisibilityTimeoutMs);
    if (!validContext(input.context) || !input.mailboxId || timeoutMs === null) return { ok: false, reason: 'unavailable' };
    const ownerOk = await this.runner.run(true, (s) => isMailboxOwnerAllowed(this.runner, s, input.mailboxId, input.context.principalId));
    if (!ownerOk) return { ok: false, reason: 'forbidden' };
    const auth = await authorizeProduct(this.authorization, input.context, 'message:pop', { kind: 'mailbox', mailboxId: input.mailboxId });
    if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
    const claimed = await this.runner.run(false, async (s) => {
      const nowMs = this.nowMs();
      if (nowMs === null) return { kind: 'unavailable' } as const;
      await this.cleanup.maybeRun(this.runner, s, nowMs, this.options.ackTombstoneTtlMs);
      if (!(await isMailboxOwnerAllowed(this.runner, s, input.mailboxId, input.context.principalId))) return { kind: 'forbidden' } as const;
      const candidate = await this.firstVisible(s, input.mailboxId, new Date(nowMs).toISOString());
      return candidate ? this.claimRecord(s, candidate, input.context.principalId, timeoutMs, nowMs) : ({ kind: 'empty' } as const);
    });
    if (claimed.kind === 'forbidden') return { ok: false, reason: 'forbidden' };
    if (claimed.kind === 'unavailable') return { ok: false, reason: 'unavailable' };
    return claimed.kind === 'empty' ? { ok: true, outcome: 'empty' } : { ok: true, outcome: 'delivery', delivery: claimed.delivery };
  }

  async peek(mailboxId: string, subscriptionId: string, maxInFlight: number): Promise<VisibleCandidate | null | 'unavailable'> {
    return this.runner.run(false, async (s) => {
      const nowMs = this.nowMs();
      if (nowMs === null) return 'unavailable' as const;
      const nowIso = new Date(nowMs).toISOString();
      await this.cleanup.maybeRun(this.runner, s, nowMs, this.options.ackTombstoneTtlMs);
      const row = (await s.execute({
        text: `SELECT COUNT(*) AS c FROM ${this.runner.table('cm_msg_deliveries')}
          WHERE "lease_subscription_id"=$1 AND "lease_id" IS NOT NULL AND "lease_expires_at" > $2`,
        values: [subscriptionId, nowIso],
      })).rows[0];
      if (asNumber(row?.['c'] ?? 0) >= maxInFlight) return null;
      const candidate = await this.firstVisible(s, mailboxId, nowIso);
      return candidate ? { deliveryId: candidate.deliveryId, mailboxId: candidate.mailboxId, messageId: candidate.messageId } : null;
    });
  }

  async claimCandidate(candidate: VisibleCandidate, ownerPrincipalId: string, timeoutMs: number, subscriptionId: string): Promise<ClaimResult> {
    return this.runner.run(false, async (s) => {
      const nowMs = this.nowMs();
      if (nowMs === null) return { kind: 'unavailable' } as const;
      const row = (await s.execute({
        text: `SELECT ${DELIVERY_COLS} FROM ${this.runner.table('cm_msg_deliveries')} WHERE "delivery_id"=$1`,
        values: [candidate.deliveryId],
      })).rows[0];
      if (!row) return { kind: 'empty' } as const;
      const current = decodeDeliveryRow(row);
      const leaseActive = current.lease !== undefined && Date.parse(current.lease.expiresAt) > nowMs;
      const expired = current.expiresAt !== undefined && Date.parse(current.expiresAt) <= nowMs;
      if (leaseActive || expired || current.mailboxId !== candidate.mailboxId) return { kind: 'empty' } as const;
      return this.claimRecord(s, current, ownerPrincipalId, timeoutMs, nowMs, subscriptionId);
    });
  }

  private async firstVisible(s: MessagingSqlSession, mailboxId: string, nowIso: string): Promise<DecodedDeliveryRow | null> {
    const row = (await s.execute({
      text: `SELECT ${DELIVERY_COLS} FROM ${this.runner.table('cm_msg_deliveries')}
        WHERE "mailbox_id"=$1
          AND ("lease_id" IS NULL OR "lease_expires_at" <= $2)
          AND ("expires_at" IS NULL OR "expires_at" > $2)
        ORDER BY "mailbox_sequence" ASC LIMIT 1`,
      values: [mailboxId, nowIso],
    })).rows[0];
    return row ? decodeDeliveryRow(row) : null;
  }

  private async claimRecord(
    s: MessagingSqlSession, stored: DecodedDeliveryRow, ownerPrincipalId: string, timeoutMs: number, nowMs: number, subscriptionId?: string,
  ): Promise<ClaimResult> {
    const nextAttempt = stored.deliveryAttempt + 1;
    if (!Number.isSafeInteger(nextAttempt)) return { kind: 'unavailable' };
    const leaseId = this.options.id('lease');
    if (!leaseId) return { kind: 'unavailable' };
    for (const table of ['cm_msg_deliveries', 'cm_msg_ack_tombstones'] as const) {
      if ((await s.execute({ text: `SELECT 1 AS ok FROM ${this.runner.table(table)} WHERE "lease_id"=$1`, values: [leaseId] })).rows[0]) {
        return { kind: 'unavailable' };
      }
    }
    const msgRow = (await s.execute({
      text: `SELECT "fingerprint","mailbox_ids_json","message_json","bytes" FROM ${this.runner.table('cm_msg_messages')} WHERE "message_id"=$1`,
      values: [stored.messageId],
    })).rows[0];
    if (!msgRow) return { kind: 'unavailable' };
    const acquiredAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + timeoutMs).toISOString();
    await s.execute({
      text: `UPDATE ${this.runner.table('cm_msg_deliveries')} SET "delivery_attempt"=$2,"lease_id"=$3,"lease_owner_principal_id"=$4,"lease_acquired_at"=$5,"lease_expires_at"=$6,"lease_subscription_id"=$7 WHERE "delivery_id"=$1`,
      values: [stored.deliveryId, nextAttempt, leaseId, ownerPrincipalId, acquiredAt, expiresAt, subscriptionId ?? null],
    });
    const delivery: MessageDelivery = {
      deliveryId: stored.deliveryId, mailboxId: stored.mailboxId, mailboxSequence: stored.mailboxSequence,
      deliveryAttempt: nextAttempt, message: decodeMessageRow(msgRow).message,
      lease: { leaseId, ownerPrincipalId, acquiredAt, expiresAt },
    };
    return { kind: 'delivery', delivery };
  }
}
