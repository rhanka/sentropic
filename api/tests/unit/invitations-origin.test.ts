import { describe, expect, it } from 'vitest';
import { admitsInviteBrowserOrigin } from '../../src/services/identity/cm-invite-origin';

const receiving = { forwardedProto: null, host: 'localhost' };

describe('A14 exact receiving origin decisions', () => {
  it('admits the exact receiving origin with same-origin fetch site', () => {
    expect(admitsInviteBrowserOrigin({ origin: 'http://localhost', fetchSite: 'same-origin', ...receiving })).toBe(true);
    expect(admitsInviteBrowserOrigin({ origin: null, fetchSite: 'same-origin', ...receiving })).toBe(true);
  });

  it('refuses missing, null, foreign and conflicting signals', () => {
    expect(admitsInviteBrowserOrigin({ origin: null, fetchSite: null, ...receiving })).toBe(false);
    expect(admitsInviteBrowserOrigin({ origin: 'null', fetchSite: 'same-origin', ...receiving })).toBe(false);
    expect(admitsInviteBrowserOrigin({ origin: 'https://evil.example', fetchSite: 'cross-site', ...receiving })).toBe(false);
    expect(admitsInviteBrowserOrigin({ origin: 'http://localhost', fetchSite: 'cross-site', ...receiving })).toBe(false);
    expect(admitsInviteBrowserOrigin({ origin: 'http://localhost', fetchSite: 'same-site', ...receiving })).toBe(false);
    expect(admitsInviteBrowserOrigin({ origin: 'https://app.sent-tech.ca', fetchSite: 'same-origin',
      forwardedProto: 'https', host: 'app.sent-tech.ca' })).toBe(true);
    expect(admitsInviteBrowserOrigin({ origin: 'http://localhost', fetchSite: 'same-origin',
      forwardedProto: null, host: null })).toBe(false);
  });
});
