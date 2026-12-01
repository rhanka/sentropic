// Release A re-cut N21: invitation-aware admission at creation. The decision
// is computed once per transaction and address and shared by roleForNewUser
// and statusForNewUser. It reads only through the creation transaction: with
// no transaction, or a read-only one, it throws identity_transaction_unbound
// and never reads through the pool. An inviter whose account is missing or
// retired is not entitled: the account is checked before locking it, and that
// case never fails the sign-up. Expiry is judged against SQL now(), the same
// instant for every statement of the creation.

import { IdentityCustodyErrorV1, IdentityNotFoundError } from '@sentropic/cluster-mesh';

import { currentCmIdentityTransaction, type CmIdentityTransaction } from './cm-transaction';
import { resolveOAuthServiceIssuer } from '../../routes/auth/oauth';

export interface InviteAdmission {
  readonly role: 'guest';
  readonly accountStatus: 'active';
  readonly approvalDueAt: null;
}

const byTransaction = new WeakMap<object, Map<string, Promise<InviteAdmission | null>>>();

/** Shared admission decision for one address in the creation transaction. */
export const decideInviteAdmission = async (input: { readonly email: string }): Promise<InviteAdmission | null> => {
  const tx = currentCmIdentityTransaction();
  if (!tx || tx.mode !== 'write') throw new IdentityCustodyErrorV1('identity_transaction_unbound');
  const email = input.email.trim().toLowerCase();
  let byEmail = byTransaction.get(tx);
  if (!byEmail) {
    byEmail = new Map();
    byTransaction.set(tx, byEmail);
  }
  let pending = byEmail.get(email);
  if (!pending) {
    pending = readInviteAdmission(tx, email);
    byEmail.set(email, pending);
  }
  return pending;
};

const isGone = (error: unknown): boolean =>
  error instanceof IdentityNotFoundError
  || (error instanceof IdentityCustodyErrorV1 && error.code === 'identity_subject_retired');

const readInviteAdmission = async (tx: CmIdentityTransaction, email: string): Promise<InviteAdmission | null> => {
  await tx.lockEmail(email);
  const expectedIss = resolveOAuthServiceIssuer();
  const open = await tx.hostTransaction.query(
    `SELECT issuer_iss, issuer_sub FROM public.invite_offers
     WHERE registry = 'platform' AND email = $1 AND state = 'queued' AND consumed_by IS NULL AND expires_at > now()
     FOR UPDATE`,
    [email]);
  const inviters = [...new Set(open.rows.map((row) => String(row.issuer_sub)))].sort();
  for (const issuerSub of inviters) {
    const account = await tx.stores.accounts.findAccount(issuerSub);
    if (!account) continue;
    try {
      await tx.lockSubject(issuerSub);
    } catch (error) {
      if (isGone(error)) continue;
      throw error;
    }
    const current = await tx.stores.accounts.findAccount(issuerSub);
    const profile = await tx.custody.profiles.find(issuerSub);
    const row = open.rows.find((candidate) => String(candidate.issuer_sub) === issuerSub);
    if (String(row?.issuer_iss) !== expectedIss) continue;
    if (!current || current.accountStatus !== 'active' || !profile || profile.emailVerified !== true) continue;
    if (current.globalRole !== 'editor' && current.globalRole !== 'admin_org'
      && current.globalRole !== 'admin_app') continue;
    return { role: 'guest', accountStatus: 'active', approvalDueAt: null };
  }
  return null;
};
