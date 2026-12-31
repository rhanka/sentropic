import { describe, expect, it } from 'vitest';

import { oauthClients } from '../../../src/db/schema';
import { toOauthClientRecord } from '../../../src/services/auth/oauth-state-adapter';

const now = new Date('2026-01-01T00:00:00.000Z');

type ClientRow = typeof oauthClients.$inferSelect;
type MalformedPatch = Partial<Record<keyof ClientRow, unknown>>;

const baseRow: ClientRow = {
  allowedScopes: ['openid', 'offline_access'],
  allowedUserIds: [],
  clientId: 'l1a-window-client',
  clientMetadataCheckedAt: null,
  clientMetadataDocumentDigest: null,
  clientMetadataDocumentUrl: null,
  clientSecretHash: 'hash:secret',
  createdAt: now,
  dpopBoundAccessTokens: false,
  grantTypes: ['authorization_code', 'refresh_token'],
  id: 'l1a-window-row',
  magicLinkSignIn: false,
  name: 'L1a Window Client',
  ownerUserId: null,
  redirectUris: ['http://localhost:5397/auth/oauth/callback'],
  refreshMaxSessionAgeSeconds: null,
  requirePkce: true,
  requireTenant: true,
  requiredAcr: null,
  resourceIndicators: [],
  responseTypes: ['code'],
  tenantId: 'sentropic',
  tokenEndpointAuthMethod: 'client_secret_basic',
  updatedAt: now,
};

// `baseRow` above keeps the fixture tied to the schema at the type level; only the deliberately
// malformed values in `patch` are cast.
const toRecord = (patch: MalformedPatch) =>
  toOauthClientRecord({ ...baseRow, ...(patch as Partial<ClientRow>) });

describe('toOauthClientRecord refresh session-age window (L1a)', () => {
  const windowCases: Array<[unknown, number | null]> = [
    [null, null],
    [undefined, null],
    [28800, 28800],
    [43200, 43200],
    [28799, -1],
    [43201, -1],
    [36000.5, -1],
    ['28800', -1],
  ];

  it.each(windowCases)('maps stored window %s to %s without throwing', (stored, expected) => {
    expect(() => toRecord({ refreshMaxSessionAgeSeconds: stored })).not.toThrow();
    expect(toRecord({ refreshMaxSessionAgeSeconds: stored }).refreshMaxSessionAgeSeconds)
      .toBe(expected);
  });

  it.each([true, false])('maps requireTenant %s', (requireTenant) => {
    expect(toRecord({ requireTenant }).requireTenant).toBe(requireTenant);
  });
});
