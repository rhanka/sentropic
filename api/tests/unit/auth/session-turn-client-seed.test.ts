import { afterEach, describe, expect, it, vi } from 'vitest';

const observed = vi.hoisted(() => ({ inserts: [] as Record<string, unknown>[], updates: [] as Record<string, unknown>[] }));

vi.mock('../../../src/db/client', () => ({ db: {
  insert: () => ({ values: (values: Record<string, unknown>) => {
    observed.inserts.push(values);
    return { onConflictDoUpdate: async ({ set }: { set: Record<string, unknown> }) => { observed.updates.push(set); } };
  } }),
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
} }));
vi.mock('../../../src/services/identity/cm-transaction', () => ({}));
vi.mock('../../../src/services/identity/cm-service-clients', () => ({}));

import { seedOAuthClients } from '../../../src/services/auth/oauth-client-seed';

const TURN_RESOURCE_SUFFIX = '/api/v1/auth/session/turn/v1';
const PAGES_RESOURCE = 'https://pages.sent-tech.ca/api/v1/mcp/apps/pages';

const reset = (): void => {
  observed.inserts.length = 0;
  observed.updates.length = 0;
};

const stpRow = (): Record<string, unknown> => {
  const row = observed.inserts.find((values) => values.clientId === 'stp');
  expect(row, 'the seed must register the stp OAuth client').toBeDefined();
  return row as Record<string, unknown>;
};

const stpUpdate = (): Record<string, unknown> => {
  const index = observed.inserts.findIndex((values) => values.clientId === 'stp');
  return observed.updates[index] ?? {};
};

describe('stp OAuth client registration', () => {
  afterEach(reset);

  it('registers the two session-turn scopes and no foreign scope', async () => {
    await seedOAuthClients();
    const scopes = stpRow().allowedScopes as string[];

    expect([...scopes].sort()).toEqual([
      'offline_access',
      'openid',
      'session:turn:read',
      'session:turn:submit',
    ]);
    // A scope outside the allowlist is refused by the authorize handler (`invalid_scope`).
    expect(scopes).not.toContain('session:turn:admin');
    expect(scopes).not.toContain('pages:artifacts:read');
  });

  it('allowlists the turn resource as the only resource indicator', async () => {
    await seedOAuthClients();
    const resources = stpRow().resourceIndicators as string[];

    // RFC 8707: default-deny, and a single audience per deployment. Pages keeps its own audience.
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatch(new RegExp(`${TURN_RESOURCE_SUFFIX}$`, 'u'));
    expect(resources).not.toContain(PAGES_RESOURCE);
  });

  it('registers as a public PKCE client able to issue a refresh token', async () => {
    await seedOAuthClients();
    const row = stpRow();

    expect(row.tokenEndpointAuthMethod).toBe('none');
    expect(row.clientSecretHash).toBeNull();
    expect(row.requirePkce).toBe(true);
    expect(row.dpopBoundAccessTokens).toBe(false);
    expect(row.redirectUris).toContain('http://127.0.0.1/auth/oauth/callback');
    expect(row.grantTypes).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token']));
    expect(stpUpdate()).toMatchObject({ tokenEndpointAuthMethod: 'none' });
    expect(stpUpdate()).toHaveProperty('resourceIndicators');
  });

  it('honours the deployment resource override', async () => {
    vi.stubEnv('SESSION_TURN_RESOURCE_URI', 'https://stp.example.test/api/v1/auth/session/turn/v1');
    try {
      await seedOAuthClients();
      expect(stpRow().resourceIndicators).toEqual(['https://stp.example.test/api/v1/auth/session/turn/v1']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
