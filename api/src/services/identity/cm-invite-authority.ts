// Release A re-cut N13: the inviter's live right to invite. The inviter is the
// product's signed-in user asserted as `{iss, sub}` by a bound product server.
// Under the inviter's subject lock the inviter needs an active account, a
// custody profile with a verified address, and global role `editor`,
// `admin_org` or `admin_app`. Every cause of refusal answers one code.

import { IdentityNotFoundError } from '@sentropic/cluster-mesh';

import { InviteHttpError } from './cm-invite-validation';

/** Minimal authority port: subject lock plus the two reads N14 reuses. */
export interface InviteAuthorityStores {
  readonly lockSubject: (subjectId: string) => Promise<void>;
  readonly findAccount: (subjectId: string) => Promise<{
    readonly accountStatus: string; readonly globalRole: string } | null>;
  readonly findProfile: (subjectId: string) => Promise<{ readonly emailVerified: boolean } | null>;
}

export async function assertPlatformInviterEntitled(stores: InviteAuthorityStores,
  inviter: { readonly iss: string; readonly sub: string }, expectedIss: string,
): Promise<{ readonly accountId: string }> {
  if (inviter.iss !== expectedIss || inviter.sub.length === 0) {
    throw new InviteHttpError(403, 'forbidden');
  }
  try {
    await stores.lockSubject(inviter.sub);
  } catch (error) {
    // An unknown subject locks nothing: it is refused like every other
    // cause, instead of surfacing the contract's not-found error as a 503.
    if (error instanceof IdentityNotFoundError) throw new InviteHttpError(403, 'forbidden');
    throw error;
  }
  const account = await stores.findAccount(inviter.sub);
  if (!account || account.accountStatus !== 'active') throw new InviteHttpError(403, 'forbidden');
  const profile = await stores.findProfile(inviter.sub);
  if (!profile || profile.emailVerified !== true) throw new InviteHttpError(403, 'forbidden');
  if (account.globalRole !== 'editor' && account.globalRole !== 'admin_org'
    && account.globalRole !== 'admin_app') throw new InviteHttpError(403, 'forbidden');
  return { accountId: inviter.sub };
}
