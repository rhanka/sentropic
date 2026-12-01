// Release A re-cut N22: settlement in the composed hook. After the account is
// created, still in the creation transaction: settle the invitation, then
// provision the neutral workspace, in that order. The bootstrap admin address
// is skipped, as the policy does. Settlement marks declined every open
// invitation whose inviter lost the right; for an invited active account it
// records the inviter as approver, appends one account.approved event naming
// inviter, invitation and client, and marks each remaining invitation granted
// with consumed_by. The domain approveAccount is never called: status and
// role are already right (N23 adds the abort rule).

import type { AuthHonoUserRecord } from '@sentropic/auth-hono';
import { IdentityCustodyErrorV1, type IdentityTransactionV1 } from '@sentropic/cluster-mesh';
import type { PoolClient } from 'pg';

import { env } from '../../config/env';
import { INVITE_AUDIT_KIND_DECLINED } from './cm-invite-store';
import { isInviteInviterEntitled, listOpenInviteInvitations, lockInviteAddress } from './cm-invite-admission';

import { resolveOAuthServiceIssuer } from '../../routes/auth/oauth';
import { provisionCmAuthWorkspace } from './cm-auth-workspace';

/** The composed creation hook: settle, then provision, in one transaction. */
export const afterCmUserCreated = async (user: AuthHonoUserRecord, tx: IdentityTransactionV1<PoolClient>): Promise<void> => {
  if (user.email === null) throw new IdentityCustodyErrorV1('identity_material_missing');
  const email = user.email.trim().toLowerCase();
  if (!(env.ADMIN_EMAIL && email === env.ADMIN_EMAIL.toLowerCase())) {
    await settleInvitationsForNewUser(tx, user.id, email, user.accountStatus);
  }
  await provisionCmAuthWorkspace(user.id, tx);
};

const settleInvitationsForNewUser = async (tx: IdentityTransactionV1<PoolClient>, userId: string, email: string,
  accountStatus: string): Promise<void> => {
  const address = await lockInviteAddress(tx, email);
  const open = await listOpenInviteInvitations(tx, address);
  if (open.length === 0) return;
  const expectedIss = resolveOAuthServiceIssuer();
  const entitled = new Map<string, boolean>();
  for (const issuerSub of [...new Set(open.map((row) => row.issuerSub))].sort()) {
    const row = open.find((candidate) => candidate.issuerSub === issuerSub);
    entitled.set(issuerSub, row ? await isInviteInviterEntitled(tx, expectedIss, row.issuerIss, issuerSub) : false);
  }
  const remaining = open.filter((row) => entitled.get(row.issuerSub));
  const now = new Date().toISOString();
  for (const row of open) {
    if (entitled.get(row.issuerSub)) continue;
    await tx.hostTransaction.query(
      `UPDATE public.invite_offers SET state = 'declined' WHERE id = $1 AND state = 'queued'`, [row.offerId]);
    await tx.hostTransaction.query(
      `UPDATE public.invite_outbox SET state = 'cancelled', claim_owner = NULL, lease_until = NULL
       WHERE offer_id = $1 AND state = 'pending'`, [row.offerId]);
    await tx.stores.audit.append({ at: now, kind: INVITE_AUDIT_KIND_DECLINED, actorId: row.issuerSub,
      subjectId: row.offerId, detail: JSON.stringify({ client: row.clientId }) });
  }
  if (accountStatus !== 'active') return;
  const earliest = [...remaining].sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs)[0];
  if (!earliest) return;
  const profile = await tx.custody.profiles.find(userId);
  if (!profile) throw new IdentityCustodyErrorV1('identity_material_missing');
  await tx.custody.profiles.put({ ...profile, approvedAt: now, approvedByUserId: earliest.issuerSub });
  await tx.stores.audit.append({ at: now, kind: 'account.approved', actorId: earliest.issuerSub,
    subjectId: userId, detail: JSON.stringify({ invitation: earliest.offerId, client: earliest.clientId }) });
  for (const row of remaining) {
    await tx.hostTransaction.query(
      `UPDATE public.invite_offers SET state = 'granted', consumed_by = $2 WHERE id = $1 AND state = 'queued'`,
      [row.offerId, userId]);
  }
};
