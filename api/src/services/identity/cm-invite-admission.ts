// Release A re-cut N21: invitation-aware admission at creation. The decision
// is computed once per transaction and address and shared by roleForNewUser
// and statusForNewUser. It reads only through the creation transaction: with
// no transaction, or a read-only one, it throws identity_transaction_unbound
// and never reads through the pool. An inviter whose account is missing or
// retired is not entitled: the account is checked before locking it, and that
// case never fails the sign-up. Expiry is judged against SQL now(), the same
// instant for every statement of the creation.

import { IdentityCustodyErrorV1, IdentityNotFoundError,
  type IdentityTransactionV1 } from '@sentropic/cluster-mesh';
import type { PoolClient } from 'pg';

import { currentCmIdentityTransaction } from './cm-transaction';
import { resolveOAuthServiceIssuer } from '../../routes/auth/oauth';

export interface InviteAdmission {
  readonly role: 'guest';
  readonly accountStatus: 'active';
  readonly approvalDueAt: null;
}

export interface OpenInviteInvitation {
  readonly offerId: string;
  readonly issuerIss: string;
  readonly issuerSub: string;
  readonly clientId: string;
  readonly expiresAtMs: number;
  readonly enqueuedAtMs: number;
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

/** Locks the address and returns its normalized form. */
export const lockInviteAddress = async (tx: IdentityTransactionV1<PoolClient>, email: string): Promise<string> => {
  const normalized = email.trim().toLowerCase();
  await tx.lockEmail(normalized);
  return normalized;
};

/** Open platform invitations for one address, locked for update. */
export const listOpenInviteInvitations = async (tx: IdentityTransactionV1<PoolClient>, email: string):
  Promise<OpenInviteInvitation[]> => {
  const found = await tx.hostTransaction.query(
    `SELECT id, issuer_iss, issuer_sub, client, expires_at, enqueued_at FROM public.invite_offers
     WHERE registry = 'platform' AND email = $1 AND state = 'queued' AND consumed_by IS NULL AND expires_at > now()
     ORDER BY enqueued_at, id FOR UPDATE`,
    [email]);
  return found.rows.map((row) => ({ offerId: String(row.id), issuerIss: String(row.issuer_iss),
    issuerSub: String(row.issuer_sub), clientId: String(row.client),
    expiresAtMs: new Date(String(row.expires_at)).getTime(),
    enqueuedAtMs: new Date(String(row.enqueued_at)).getTime() }));
};

/** Live entitlement of one inviter: the account exists first (so a missing or
 * retired inviter never fails the sign-up), then the subject is locked and
 * reread with its custody profile. */
export const isInviteInviterEntitled = async (tx: IdentityTransactionV1<PoolClient>, expectedIss: string,
  issuerIss: string, issuerSub: string): Promise<boolean> => {
  if (issuerIss !== expectedIss) return false;
  const account = await tx.stores.accounts.findAccount(issuerSub);
  if (!account) return false;
  try {
    await tx.lockSubject(issuerSub);
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
  const current = await tx.stores.accounts.findAccount(issuerSub);
  const profile = await tx.custody.profiles.find(issuerSub);
  if (!current || current.accountStatus !== 'active' || !profile || profile.emailVerified !== true) return false;
  return current.globalRole === 'editor' || current.globalRole === 'admin_org'
    || current.globalRole === 'admin_app';
};

const readInviteAdmission = async (tx: IdentityTransactionV1<PoolClient>, email: string): Promise<InviteAdmission | null> => {
  const address = await lockInviteAddress(tx, email);
  const expectedIss = resolveOAuthServiceIssuer();
  const open = await listOpenInviteInvitations(tx, address);
  const inviters = [...new Set(open.map((row) => row.issuerSub))].sort();
  for (const issuerSub of inviters) {
    const row = open.find((candidate) => candidate.issuerSub === issuerSub);
    if (row && await isInviteInviterEntitled(tx, expectedIss, row.issuerIss, issuerSub)) {
      return { role: 'guest', accountStatus: 'active', approvalDueAt: null };
    }
  }
  return null;
};
