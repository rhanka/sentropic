import { describe, expect, it, vi } from 'vitest';

import {
  createDefaultOAuthConsentLabels,
  createFrenchOAuthConsentLabels,
  describeOAuthScope,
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
    expect(labels.offlineContinuation)
      .toBe('This application can continue for 15 days, even after you close your browser.');
    expect(french.offlineContinuation)
      .toBe('Cette application pourra continuer pendant 15 jours, même si vous fermez votre navigateur.');
    expect([labels.technicalDetailsLabel, french.technicalDetailsLabel])
      .toEqual(['Technical details', 'Détails techniques']);
    expect(labels.defaultAudienceLabel).toContain('Default');
    expect(labels.approve).toBe('Allow');
    expect(labels.scopeDescriptions.email).toContain('email');
    expect(french.deny).toBe('Refuser');
    expect(french.scopeDescriptions.profile).toContain('profil');
  });

  it.each([
    ['pages:artifacts:read', 'Lire vos pages et leurs commentaires.', 'Read your pages and their comments.'],
    ['pages:artifacts:write', 'Publier et modifier vos pages, et y écrire des commentaires.',
      'Publish and edit your pages, and write comments on them.'],
    ['immo:artifacts:read', 'Lire vos pages Immo.', 'Read your Immo pages.'],
    ['immo:artifacts:write', 'Créer et modifier vos pages Immo.', 'Create and edit your Immo pages.'],
    ['other:scope', 'Autre accès demandé : other:scope', 'Other access requested: other:scope'],
    ['constructor', 'Autre accès demandé : constructor', 'Other access requested: constructor'],
  ])('describes the scope %s in both languages', (scope, french, english) => {
    expect(describeOAuthScope(createFrenchOAuthConsentLabels(), scope)).toBe(french);
    expect(describeOAuthScope(createDefaultOAuthConsentLabels(), scope)).toBe(english);
  });

  it('keeps the other descriptions when a host changes one', () => {
    const labels = createFrenchOAuthConsentLabels({ scopeDescriptions: { profile: 'Votre nom.' } });
    expect(describeOAuthScope(labels, 'profile')).toBe('Votre nom.');
    expect(describeOAuthScope(labels, 'openid')).toBe('Confirmer votre identité avec ce compte.');
  });
});
