import { describe, expect, it } from 'vitest';

import { deliveryOfOutboxState, managementStatusOf } from '../../src/services/identity/cm-invite-status';
import { InviteHttpError } from '../../src/services/identity/cm-invite-validation';

describe('N16 status mapping', () => {
  it('computes expiry strictly after the deadline and passes other states through', () => {
    expect(managementStatusOf('queued', 1000, 1001)).toBe('expired');
    expect(managementStatusOf('queued', 1000, 1000)).toBe('queued');
    expect(managementStatusOf('queued', 1000, 999)).toBe('queued');
    for (const state of ['granted', 'revoked', 'declined'] as const) {
      expect(managementStatusOf(state, 1000, 9999)).toBe(state);
    }
    expect(() => managementStatusOf('held', 1000, 9999)).toThrow(InviteHttpError);
  });

  it('reads delivery from the mail job with pending as queued', () => {
    expect(deliveryOfOutboxState('pending')).toBe('queued');
    expect(deliveryOfOutboxState(null)).toBe('queued');
    for (const state of ['sent', 'failed', 'cancelled'] as const) {
      expect(deliveryOfOutboxState(state)).toBe(state);
    }
  });
});
