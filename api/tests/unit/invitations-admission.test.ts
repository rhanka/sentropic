import { describe, expect, it } from 'vitest';

import { decideInviteAdmission } from '../../src/services/identity/cm-invite-admission';

describe('N21 invitation-aware admission', () => {
  it('RED: the decision without a bound transaction throws instead of reading through the pool', async () => {
    await expect(decideInviteAdmission({ email: 'nobody@example.com' })).rejects
      .toThrow('identity_transaction_unbound');
  });
});
