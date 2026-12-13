import { describe, expect, it, vi } from 'vitest';

import {
  createDefaultOAuthConsentLabels,
  createFrenchOAuthConsentLabels,
  type OAuthConsentTransport,
} from '../src/index.js';

describe('OAuth consent contracts', () => {
  it('defines a dedicated transport for consent details and decisions', async () => {
    const transport: OAuthConsentTransport = {
      getConsent: vi.fn(async () => ({
        clientName: 'Example RP',
        redirectUri: 'http://localhost:5397/callback',
        scopes: ['openid', 'profile', 'email'],
      })),
      submitConsentDecision: vi.fn(async () => ({
        redirectTo: 'http://localhost:5397/callback?code=code-1&state=state-1',
      })),
    };

    await expect(transport.getConsent({ state: 'sealed-state' })).resolves.toMatchObject({
      clientName: 'Example RP',
      scopes: ['openid', 'profile', 'email'],
    });
    await expect(transport.submitConsentDecision({ decision: 'approve', state: 'sealed-state' })).resolves.toEqual({
      redirectTo: 'http://localhost:5397/callback?code=code-1&state=state-1',
    });
  });

  it('creates default and French labels with scope descriptions and overrides', () => {
    const labels = createDefaultOAuthConsentLabels({
      approve: 'Allow',
    });
    const french = createFrenchOAuthConsentLabels();

    expect(labels.title).toBe('Authorize application');
    expect(labels.offlineContinuation).toContain('15 days');
    expect(labels.offlineWithdrawal).toContain('all');
    expect(labels.defaultAudienceLabel).toContain('Default');
    expect(labels.approve).toBe('Allow');
    expect(labels.scopeDescriptions.email).toContain('email');
    expect(labels.scopeDescriptions['immo:artifacts:read']).toContain('Immo artifacts');
    expect(labels.scopeDescriptions['immo:artifacts:write']).toContain('Immo artifacts');
    expect(labels.scopeDescriptions['pages:artifacts:read']).toContain('Pages artifacts');
    expect(labels.scopeDescriptions['pages:artifacts:write']).toContain('Pages artifacts');
    expect(french.deny).toBe('Refuser');
    expect(french.scopeDescriptions.profile).toContain('profil');
    expect(french.scopeDescriptions['immo:artifacts:read']).toContain('artefacts');
    expect(french.scopeDescriptions['immo:artifacts:write']).toContain('artefacts');
    expect(french.scopeDescriptions['pages:artifacts:read']).toContain('artefacts');
    expect(french.scopeDescriptions['pages:artifacts:write']).toContain('artefacts');
  });
});
