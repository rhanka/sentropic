import { authorizeProduct, type ResolvedMessagingOptions } from './local-support.js';
import type { MailboxId, MessagingProductContext } from './message-contracts.js';
import type { MessagingProductAuthorizationPort } from './product-authorization.js';
import { validContext } from './validation.js';
import type { MailboxHealthResult, MessagingSqlRunner, PurgeMailboxResult, PurgeRegistrationResult } from './durable-contracts.js';
import { cleanupDurableState, ensureMailbox, isMailboxOwnerAllowed } from './durable-sql-cleanup.js';
import { asNumber } from './durable-sql-decoders.js';

export const bindDurableMailboxOwner = async (
  r: MessagingSqlRunner, mailboxId: MailboxId, ownerPrincipalId: string,
): Promise<void> => {
  if (!mailboxId || !ownerPrincipalId) throw new RangeError('mailboxId and ownerPrincipalId are required');
  await r.run(false, async (s) => {
    await ensureMailbox(r, s, mailboxId);
    const row = (await s.execute({
      text: `SELECT "owner_principal_id" FROM ${r.table('cm_msg_mailboxes')} WHERE "mailbox_id" = $1`, values: [mailboxId],
    })).rows[0];
    if (row?.['owner_principal_id'] != null && String(row['owner_principal_id']) !== ownerPrincipalId) {
      throw new Error(`Mailbox already bound to another owner: ${mailboxId}`);
    }
    await s.execute({
      text: `UPDATE ${r.table('cm_msg_mailboxes')} SET "owner_principal_id" = $2 WHERE "mailbox_id" = $1`,
      values: [mailboxId, ownerPrincipalId],
    });
  });
};

export const readDurableMailboxOwner = (r: MessagingSqlRunner, mailboxId: MailboxId): Promise<string | null> =>
  r.run(true, async (s) => {
    const row = (await s.execute({
      text: `SELECT "owner_principal_id" FROM ${r.table('cm_msg_mailboxes')} WHERE "mailbox_id" = $1`, values: [mailboxId],
    })).rows[0];
    return row?.['owner_principal_id'] == null ? null : String(row['owner_principal_id']);
  });

export const readDurableMailboxHealth = async (
  r: MessagingSqlRunner, options: ResolvedMessagingOptions, authorization: MessagingProductAuthorizationPort,
  input: { readonly context: MessagingProductContext; readonly mailboxId: MailboxId; readonly resetExpired?: boolean },
): Promise<MailboxHealthResult> => {
  if (!validContext(input.context) || !input.mailboxId) return { ok: false, reason: 'unavailable' };
  const ownerOk = await r.run(true, (s) => isMailboxOwnerAllowed(r, s, input.mailboxId, input.context.principalId));
  if (!ownerOk) return { ok: false, reason: 'forbidden' };
  const auth = await authorizeProduct(authorization, input.context, 'message:pop', { kind: 'mailbox', mailboxId: input.mailboxId });
  if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
  return r.run(false, async (s) => {
    const nowMs = options.now().getTime();
    if (Number.isFinite(nowMs)) await cleanupDurableState(r, s, nowMs, options.ackTombstoneTtlMs);
    const mb = (await s.execute({
      text: `SELECT "expired_since_last_pop","quarantined_count" FROM ${r.table('cm_msg_mailboxes')} WHERE "mailbox_id" = $1`,
      values: [input.mailboxId],
    })).rows[0];
    const stats = (await s.execute({
      text: `SELECT COUNT(*) AS pending, MIN("enqueued_at") AS oldest FROM ${r.table('cm_msg_deliveries')} WHERE "mailbox_id" = $1`,
      values: [input.mailboxId],
    })).rows[0];
    if (input.resetExpired && mb) {
      await s.execute({ text: `UPDATE ${r.table('cm_msg_mailboxes')} SET "expired_since_last_pop" = 0 WHERE "mailbox_id" = $1`, values: [input.mailboxId] });
    }
    return {
      ok: true,
      health: {
        pending: asNumber(stats?.['pending'] ?? 0),
        oldestPendingAt: stats?.['oldest'] == null ? null : String(stats['oldest']),
        expiredSinceLastPop: asNumber(mb?.['expired_since_last_pop'] ?? 0),
        quarantined: asNumber(mb?.['quarantined_count'] ?? 0),
      },
    };
  });
};

export const purgeDurableMailbox = async (
  r: MessagingSqlRunner, authorization: MessagingProductAuthorizationPort,
  input: { readonly context: MessagingProductContext; readonly mailboxId: MailboxId },
  onSignal: () => void,
): Promise<PurgeMailboxResult> => {
  if (!validContext(input.context) || !input.mailboxId) return { ok: false, reason: 'unavailable' };
  const ownerOk = await r.run(true, (s) => isMailboxOwnerAllowed(r, s, input.mailboxId, input.context.principalId));
  if (!ownerOk) return { ok: false, reason: 'forbidden' };
  const auth = await authorizeProduct(authorization, input.context, 'message:ack', { kind: 'mailbox', mailboxId: input.mailboxId });
  if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
  const res = await r.run(false, async (s) => {
    const msgIds = (await s.execute({ text: `SELECT DISTINCT "message_id" FROM ${r.table('cm_msg_deliveries')} WHERE "mailbox_id" = $1`, values: [input.mailboxId] })).rows.map((row) => String(row['message_id']));
    const del = await s.execute({ text: `DELETE FROM ${r.table('cm_msg_deliveries')} WHERE "mailbox_id" = $1`, values: [input.mailboxId] });
    await s.execute({ text: `DELETE FROM ${r.table('cm_msg_ack_tombstones')} WHERE "mailbox_id" = $1`, values: [input.mailboxId] });
    let purgedMessages = 0;
    for (const messageId of msgIds) {
      const rem = (await s.execute({ text: `SELECT COUNT(*) AS c FROM ${r.table('cm_msg_deliveries')} WHERE "message_id" = $1`, values: [messageId] })).rows[0];
      if (asNumber(rem?.['c'] ?? 0) === 0) purgedMessages += (await s.execute({ text: `DELETE FROM ${r.table('cm_msg_messages')} WHERE "message_id" = $1`, values: [messageId] })).rowCount ?? 0;
    }
    return { purgedDeliveries: del.rowCount ?? 0, purgedMessages };
  });
  onSignal();
  return { ok: true, ...res };
};

export const purgeDurableRegistration = async (
  r: MessagingSqlRunner, registrationId: string, onSignal: () => void,
): Promise<PurgeRegistrationResult> => {
  if (!registrationId) return { ok: false, reason: 'unavailable' };
  const res = await r.run(false, async (s) => {
    const msgIds = (await s.execute({ text: `SELECT "message_id" FROM ${r.table('cm_msg_messages')} WHERE "registration_id" = $1`, values: [registrationId] })).rows.map((row) => String(row['message_id']));
    let purgedDeliveries = 0; let purgedMessages = 0;
    for (const messageId of msgIds) {
      purgedDeliveries += (await s.execute({ text: `DELETE FROM ${r.table('cm_msg_deliveries')} WHERE "message_id" = $1`, values: [messageId] })).rowCount ?? 0;
      await s.execute({ text: `DELETE FROM ${r.table('cm_msg_ack_tombstones')} WHERE "message_id" = $1`, values: [messageId] });
      purgedMessages += (await s.execute({ text: `DELETE FROM ${r.table('cm_msg_messages')} WHERE "message_id" = $1`, values: [messageId] })).rowCount ?? 0;
    }
    return { purgedDeliveries, purgedMessages };
  });
  onSignal();
  return { ok: true, ...res };
};
