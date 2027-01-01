import type { Hono } from 'hono';
import {
  createAssistantRegistrationCodec, DYNAMIC_CLIENT_PREFIX, mountAssistantRegistration,
  parseAssistantCallback,
} from './assistant-registration.js';
import type { OauthClientRecord, OauthStateStorePort } from './state-store-types.js';
import { sha256Base64url } from './crypto-utils.js';

export interface OAuthAssistantProduct {
  name: string;
  resource: string;
  scopes: readonly string[];
}

export interface OAuthAssistantOptions {
  mode?: string;
  products?: readonly OAuthAssistantProduct[];
  registrationSecret: () => string;
  now?: () => number;
  log?: (event: {
    type: 'registration' | 'agreement';
    client_mark: string | null;
    return_site: string | null;
    status: number;
  }) => void;
}

export const isDynamicAssistant = (clientId: string): boolean =>
  clientId.startsWith(DYNAMIC_CLIENT_PREFIX);

const offlineAccess = 'offline_access';

export const createOAuthAssistants = (options: OAuthAssistantOptions) => {
  const products = [...options.products ?? []];
  const mode = options.mode ?? 'closed';
  if (mode !== 'open' && mode !== 'closed') throw new Error('OAUTH_ASSISTANTS must be open or closed.');

  const resources = products.map(product => product.resource);
  if (new Set(resources).size !== resources.length || products.some(({ name, resource, scopes }) =>
    !name.trim() || parseAssistantCallback(resource)?.protocol !== 'https:' ||
    !scopes.length || scopes.some(scope => !/^[a-z][a-z0-9:_-]*$/u.test(scope) ||
      ['openid', 'profile', 'email', offlineAccess].includes(scope)))) {
    throw new Error('OAUTH_ASSISTANT_PRODUCTS_JSON must contain distinct HTTPS products with names and product scopes.');
  }
  const productByResource = new Map(products.map(product => [product.resource, product]));
  const enabled = mode === 'open' && products.length > 0;
  const now = options.now ?? Date.now;
  let codec: ReturnType<typeof createAssistantRegistrationCodec> | undefined;
  const registrationCodec = () => codec ??= createAssistantRegistrationCodec(options.registrationSecret());
  const log = async (type: 'registration' | 'agreement', id: string | null, host: string | null, status: number) => {
    try {
      if (options.log) options.log({ type, client_mark: id ? (await sha256Base64url(id)).slice(0, 12) : null,
        return_site: host, status });
    } catch {
      // OAuth does not depend on the audit sink.
    }
  };
  const allowedScopes = [...new Set(products.flatMap(product => [...product.scopes])), offlineAccess];
  return {
    enabled,
    discoveryScopes: enabled ? allowedScopes : [],
    mountRegistration(router: Hono, path: string) {
      if (!enabled) return;
      mountAssistantRegistration(router, path, {
        codec: registrationCodec(), now,
        log: (id, host, status) => { void log('registration', id, host, status); },
      });
    },
    async findClient(store: OauthStateStorePort, clientId: string): Promise<OauthClientRecord | null> {
      const stored = await store.findClient(clientId);
      if (!isDynamicAssistant(clientId)) return stored;
      if (!enabled) return null;
      if (stored) return stored;
      const metadata = await registrationCodec().unseal(clientId);
      if (!metadata) return null;
      const at = new Date(now());
      return {
        id: clientId, clientId, name: metadata.client_name, redirectUris: metadata.redirect_uris,
        allowedScopes, resourceIndicators: resources, grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'], tokenEndpointAuthMethod: 'none', requirePkce: true,
        dpopBoundAccessTokens: false, requireTenant: false, tenantId: null, ownerUserId: null,
        clientSecretHash: null, createdAt: at, updatedAt: at,
      };
    },
    async declaresRenewal(clientId: string): Promise<boolean> {
      return (await registrationCodec().unseal(clientId))?.grant_types.includes('refresh_token') ?? false;
    },
    product(resource: string | null | undefined) {
      return resource ? productByResource.get(resource) : undefined;
    },
    inferProduct(scopes: readonly string[]) {
      const matching = products.filter(product => scopes.some(scope => product.scopes.includes(scope)));
      return matching.length === 1 ? matching[0] : undefined;
    },
    allowsGrant(client: OauthClientRecord, resource: string | null | undefined, scope: string): boolean {
      const product = resource ? productByResource.get(resource) : undefined;
      return enabled && Boolean(product && client.resourceIndicators?.includes(product.resource) &&
        scope.split(/\s+/u).filter(Boolean).every(value => client.allowedScopes.includes(value) &&
          (value === offlineAccess || product.scopes.includes(value))));
    },
    logAgreement: (id: string, uri: string, status: number) => log('agreement', id, new URL(uri).hostname, status),
  };
};

export type OAuthAssistants = ReturnType<typeof createOAuthAssistants>;
