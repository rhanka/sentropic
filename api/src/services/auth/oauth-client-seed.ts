import { createHash } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { env } from '../../config/env';
import { db } from '../../db/client';
import { oauthClients, serviceClients } from '../../db/schema';
import { sessionTurnResource } from '../chat/session-turn-authorizer';
import { bindCmAppDatabase, runCmIdentityWrite } from '../identity/cm-transaction';
import { bindCmServiceClientTenant, findCmServiceClientBinding } from '../identity/cm-service-clients';

const REDIRECT_URIS = [
  'http://localhost:5397/auth/oauth/callback',
  'http://localhost:5173/auth/oauth/callback',
];

// BR-39m Phase A0: PLACEHOLDER design-system redirect URIs (fork F5 — the
// design-system origin/port is not yet user-validated). Confirm before merge.
const DESIGN_SYSTEM_REDIRECT_URIS = [
  'http://localhost:5399/auth/oauth/callback',
  'http://localhost:6006/auth/oauth/callback',
];

// RFC 8252 §7.3: a port-less loopback IP redirect is matched at any port, so a CLI that binds an
// ephemeral port never needs a re-registration.
const CLI_REDIRECT_URIS = [
  'http://127.0.0.1/auth/oauth/callback',
  'http://[::1]/auth/oauth/callback',
];

export interface SeededOAuthClient {
  clientId: string;
  dpopBoundAccessTokens: boolean;
  name: string;
}

interface OAuthClientConfig {
  allowedScopes?: string[];
  clientId: string;
  /** `null` for a public (PKCE-only) client: no secret is ever stored or compared. */
  clientSecret: string | null;
  dpopBoundAccessTokens: boolean;
  grantTypes?: string[];
  id: string;
  name: string;
  redirectUris: string[];
  requireTenant?: boolean;
  resourceIndicators?: string[];
  tokenEndpointAuthMethod?: string;
}

export const seedOAuthClients = async (): Promise<SeededOAuthClient[]> => {
  const clients: OAuthClientConfig[] = [
    {
      clientId: 'example-mock-rp',
      clientSecret: 'example-mock-rp-secret-dev-only',
      dpopBoundAccessTokens: false,
      id: 'seed-example-mock-rp',
      name: 'Example Mock RP',
      redirectUris: REDIRECT_URIS,
    },
    {
      clientId: 'example-dpop-rp',
      clientSecret: 'example-dpop-rp-secret-dev-only',
      dpopBoundAccessTokens: true,
      id: 'seed-example-dpop-rp',
      name: 'Example DPoP RP',
      redirectUris: REDIRECT_URIS,
    },
    // BR-39m Phase A0: the standalone IdP's only client. `design-system` uses
    // "free auth" (app-side optional login; sub + email is enough), so no token
    // claim set, no tenant, no membership. PLACEHOLDER redirect URIs (fork F5 /
    // design-system origin not yet user-validated) — confirm before merge.
    {
      clientId: 'design-system',
      clientSecret: 'design-system-secret-dev-only',
      dpopBoundAccessTokens: false,
      id: 'seed-design-system',
      name: 'Sentropic Design System',
      redirectUris: DESIGN_SYSTEM_REDIRECT_URIS,
      requireTenant: false,
    },
    // The owner's `stp` session-turn CLI. A public client (no secret to distribute or leak), so
    // PKCE is the only proof; `refresh_token` is what makes the refresh grant offerable at all
    // (`offline_access` is ignored for a client that cannot refresh). Its single RFC 8707 audience
    // is the turn resource, which is also the only audience the turn authorizer accepts: a `pages`
    // or MCP token cannot reach the turn routes, and this token cannot reach theirs.
    {
      allowedScopes: ['openid', 'offline_access', 'session:turn:submit', 'session:turn:read'],
      clientId: 'stp',
      clientSecret: null,
      dpopBoundAccessTokens: false,
      grantTypes: ['authorization_code', 'refresh_token'],
      id: 'seed-stp',
      name: 'stp session-turn CLI',
      redirectUris: CLI_REDIRECT_URIS,
      resourceIndicators: [sessionTurnResource()],
      tokenEndpointAuthMethod: 'none',
    },
  ];

  const now = new Date();
  const seeded: SeededOAuthClient[] = [];

  for (const client of clients) {
    const values = {
      allowedScopes: client.allowedScopes ?? ['openid', 'profile', 'email'],
      clientId: client.clientId,
      clientSecretHash: client.clientSecret === null ? null : hashSecret(client.clientSecret),
      createdAt: now,
      dpopBoundAccessTokens: client.dpopBoundAccessTokens,
      grantTypes: client.grantTypes ?? ['authorization_code'],
      id: client.id,
      name: client.name,
      redirectUris: client.redirectUris,
      requirePkce: true,
      requireTenant: client.requireTenant ?? true,
      responseTypes: ['code'],
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod ?? 'client_secret_basic',
      updatedAt: now,
    };

    await db
      .insert(oauthClients)
      .values({
        ...values,
        // Omitted, not `[]`: an existing client keeps the column default (default-deny).
        ...(client.resourceIndicators === undefined ? {} : { resourceIndicators: client.resourceIndicators }),
      })
      .onConflictDoUpdate({
        set: {
          allowedScopes: values.allowedScopes,
          clientSecretHash: values.clientSecretHash,
          dpopBoundAccessTokens: values.dpopBoundAccessTokens,
          grantTypes: values.grantTypes,
          name: values.name,
          redirectUris: values.redirectUris,
          requirePkce: values.requirePkce,
          ...(client.requireTenant === undefined ? {} : { requireTenant: client.requireTenant }),
          ...(client.resourceIndicators === undefined ? {} : { resourceIndicators: client.resourceIndicators }),
          responseTypes: values.responseTypes,
          tokenEndpointAuthMethod: values.tokenEndpointAuthMethod,
          updatedAt: now,
        },
        target: oauthClients.clientId,
      });

    const [row] = await db
      .select({
        clientId: oauthClients.clientId,
        dpopBoundAccessTokens: oauthClients.dpopBoundAccessTokens,
        name: oauthClients.name,
      })
      .from(oauthClients)
      .where(eq(oauthClients.clientId, client.clientId))
      .limit(1);
    if (row) seeded.push(row);
  }

  return seeded;
};

const hashSecret = (secret: string): string => createHash('sha256').update(secret).digest('hex');

export interface SeededServiceClient {
  clientId: string;
  dpopBoundAccessTokens: boolean;
  displayName: string | null;
}

/**
 * Seed a sample S2S `service_clients` row plus the self-S2S dogfood client
 * (BR39d-D10). The dev/test/e2e secret is well-known and must never be used in
 * production. The resource indicator defaults to the configured service resource
 * URI (falls back to the local issuer).
 */
export const seedServiceClients = async (): Promise<SeededServiceClient[]> => {
  const resource =
    env.OAUTH_SERVICE_RESOURCE_URI ??
    env.OAUTH_ISSUER_URL ??
    `http://localhost:${process.env.API_PORT ?? env.PORT}`;

  const selfClientId = env.OAUTH_SELF_SERVICE_CLIENT_ID ?? 'sentropic-self-s2s';
  const selfClientSecret = env.OAUTH_SELF_SERVICE_CLIENT_SECRET ?? 'sentropic-self-s2s-secret-dev-only';

  const clients: {
    allowedScopes: string[];
    clientId: string;
    clientSecret: string;
    displayName: string;
    dpopBoundAccessTokens: boolean;
    exchangePolicy?: Record<string, unknown> | null;
    id: string;
    resourceIndicators?: string[];
  }[] = [
    {
      allowedScopes: ['service:ping', 'service:read'],
      clientId: 'example-service-rp',
      clientSecret: 'example-service-rp-secret-dev-only',
      displayName: 'Example Service RP',
      dpopBoundAccessTokens: false,
      id: 'seed-example-service-rp',
    },
    {
      allowedScopes: ['service:ping'],
      clientId: selfClientId,
      clientSecret: selfClientSecret,
      displayName: 'Sentropic Self S2S (dogfood)',
      dpopBoundAccessTokens: false,
      id: 'seed-sentropic-self-s2s',
    },
    // 2-IdP: the Immo MCP workload client (RFC 8693 token exchange only). The secret
    // below is dev/test-only and must never be used in production; operational
    // credentials are provisioned through the established protected channel.
    {
      allowedScopes: ['immo:search'],
      clientId: 'immo-mcp-workload',
      clientSecret: 'immo-mcp-workload-secret-dev-only',
      displayName: 'Immo MCP workload (token exchange only)',
      dpopBoundAccessTokens: false,
      exchangePolicy: {
        actorSub: 'immo-mcp-workload',
        allowClientCredentials: false,
        allowedScopes: ['immo:search'],
        allowedSubjectAudiences: ['https://immo.sent-tech.ca/mcp'],
        allowedSubjectClients: ['immo-mcp'],
        allowedTargetAudiences: ['https://immo.sent-tech.ca'],
        enabled: true,
        environment: null,
        maxTtlSeconds: 300,
      },
      id: 'seed-immo-mcp-workload',
      resourceIndicators: ['https://immo.sent-tech.ca'],
    },
  ];

  const now = new Date();
  const seeded: SeededServiceClient[] = [];

  for (const client of clients) {
    const values = {
      allowedScopes: client.allowedScopes,
      clientId: client.clientId,
      clientSecretHash: hashSecret(client.clientSecret),
      createdAt: now,
      displayName: client.displayName,
      dpopBoundAccessTokens: client.dpopBoundAccessTokens,
      exchangePolicy: client.exchangePolicy ?? null,
      id: client.id,
      resourceIndicators: client.resourceIndicators ?? [resource],
      revokedAt: null,
    };

    const seededRow = await runCmIdentityWrite(async tx => {
      const database = bindCmAppDatabase(tx);
      await database
        .insert(serviceClients)
        .values(values)
        .onConflictDoUpdate({
          set: {
            allowedScopes: values.allowedScopes,
            clientSecretHash: values.clientSecretHash,
            displayName: values.displayName,
            dpopBoundAccessTokens: values.dpopBoundAccessTokens,
            exchangePolicy: values.exchangePolicy,
            resourceIndicators: values.resourceIndicators,
            revokedAt: null,
          },
          target: serviceClients.clientId,
        });

      // Explicit bootstrap policy; preserve any existing CM binding, including suspension.
      if (!await findCmServiceClientBinding(client.clientId)) {
        await bindCmServiceClientTenant(tx, client.clientId, 'sentropic');
      }
      const [row] = await database
        .select({
          clientId: serviceClients.clientId,
          displayName: serviceClients.displayName,
          dpopBoundAccessTokens: serviceClients.dpopBoundAccessTokens,
        })
        .from(serviceClients)
        .where(eq(serviceClients.clientId, client.clientId))
        .limit(1);
      return row;
    });
    if (seededRow) seeded.push(seededRow);
  }

  return seeded;
};
