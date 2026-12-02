import { describe, expect, it } from 'vitest';
import { InviteHttpError } from '../../src/services/identity/cm-invite-validation';
import { assertPlatformInviterEntitled } from '../../src/services/identity/cm-invite-authority';

const ISSUER = 'https://auth.sent-tech.ca';

type Account = { accountStatus: string; globalRole: string } | null;
type Profile = { emailVerified: boolean } | null;

const txFor = (account: Account, profile: Profile) => {
  const locked: string[] = [];
  return {
    locked,
    lockSubject: async (id: string): Promise<void> => { locked.push(id); },
    findAccount: async (): Promise<Account> => account,
    findProfile: async (): Promise<Profile> => profile,
  };
};

const entitled = { iss: ISSUER, sub: 'owner-1' };
const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); return 'ok'; }
  catch (error) { return error instanceof InviteHttpError ? `${error.status} ${error.code}` : 'throw'; }
};

describe('N13 inviter authority under locks', () => {
  it('RED: accepts an active verified editor, admin_org or admin_app', async () => {
    for (const role of ['editor', 'admin_org', 'admin_app']) {
      const tx = txFor({ accountStatus: 'active', globalRole: role }, { emailVerified: true });
      await expect(assertPlatformInviterEntitled(tx, entitled, ISSUER)).resolves.toEqual({ accountId: 'owner-1' });
      expect(tx.locked).toEqual(['owner-1']);
    }
  });

  it('RED: one forbidden code for every cause', async () => {
    const cases: Array<[string, Account, Profile]> = [
      ['guest', { accountStatus: 'active', globalRole: 'guest' }, { emailVerified: true }],
      ['pending', { accountStatus: 'pending_admin_approval', globalRole: 'editor' }, { emailVerified: true }],
      ['disabled', { accountStatus: 'disabled', globalRole: 'editor' }, { emailVerified: true }],
      ['unknown', null, { emailVerified: true }],
      ['missing profile', { accountStatus: 'active', globalRole: 'editor' }, null],
      ['unverified profile', { accountStatus: 'active', globalRole: 'editor' }, { emailVerified: false }],
      ['foreign issuer', { accountStatus: 'active', globalRole: 'editor' }, { emailVerified: true }],
    ];
    for (const [name, account, profile] of cases) {
      const inviter = name === 'foreign issuer' ? { iss: 'https://evil.test', sub: 'owner-1' } : entitled;
      expect(await codeOf(() => assertPlatformInviterEntitled(txFor(account, profile), inviter, ISSUER)), name)
        .toBe('403 forbidden');
    }
  });
});
