import { describe, expect, it } from 'vitest';

import { IdentityCustodyErrorV1 } from '@sentropic/cluster-mesh';

import { decideInviteAdmission } from '../../src/services/identity/cm-invite-admission';

describe('N21 invitation-aware admission', () => {
  it('RED: the decision without a bound transaction throws instead of reading through the pool', async () => {
    const error = await decideInviteAdmission({ email: 'nobody@example.com' }).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_transaction_unbound');
  });
});
