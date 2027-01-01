import type { Context } from 'hono';
import type { AuthHonoPorts } from '../ports.js';
import type { OAuthAuthorizeHandlerOptions, ValidatedAuthorizeRequest } from './authorize-handler.js';
import type { OAuthAssistants } from './assistant-policy.js';
import { oauthJsonError } from './http-utils.js';
import { isDynamicAssistant } from './redirect-utils.js';
import type { OauthClientRecord } from './state-store-types.js';

export const findAuthorizationClient = (
  options: { assistants?: OAuthAssistants; ports: AuthHonoPorts },
  clientId: string,
): Promise<OauthClientRecord | null> => {
  const store = options.ports.oauthStateStore;
  if (!isDynamicAssistant(clientId)) return store.findClient(clientId);
  return options.assistants?.findClient(store, clientId) ?? Promise.resolve(null);
};

type AssistantUiOptions = { assistantUiBaseUrl?: string; consentUrl?: string };

export const withAssistantUi = <T extends AssistantUiOptions>(options: T): T => {
  const { assistantUiBaseUrl: base } = options;
  if (!base) return options;
  return {
    ...options,
    consentUrl: new URL('/auth/oauth/consent', base).href,
    loginUrl: new URL('/auth/login', base).href,
    registerUrl: new URL('/auth/register', base).href,
  };
};

export const validateAssistantAuthorization = async (
  c: Context, options: OAuthAuthorizeHandlerOptions, client: OauthClientRecord, redirectUri: string,
): Promise<ValidatedAuthorizeRequest | Response> => {
  if (c.req.query('response_type') !== 'code') {
    return oauthJsonError(c, 400, 'unsupported_response_type', 'Only code is supported.');
  }
  const codeChallenge = c.req.query('code_challenge') ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge) || c.req.query('code_challenge_method') !== 'S256') {
    return oauthJsonError(c, 400, 'invalid_request', 'A PKCE S256 challenge is required.');
  }

  const requestedScopes = (c.req.query('scope') ?? '').split(/\s+/u).filter(Boolean);
  const resources = c.req.queries('resource') ?? [];
  const assistants = options.assistants;
  const product = resources.length ? assistants?.product(resources[0]) : assistants?.inferProduct(requestedScopes);
  if (resources.length > 1 || !product) {
    return oauthJsonError(c, 400, 'invalid_target', 'One enabled product is required.');
  }
  const known = product.scopes.filter(scope => requestedScopes.includes(scope));
  const scopes = [...new Set(known.length ? known : product.scopes)];
  if (options.ports.oauthRefresh && options.ports.consentStore &&
      (requestedScopes.includes('offline_access') || await assistants?.declaresRenewal(client.clientId))) {
    scopes.push('offline_access');
  }
  const scope = scopes.join(' ');
  if (!assistants?.allowsGrant(client, product.resource, scope)) {
    return oauthJsonError(c, 400, 'invalid_scope', 'The requested product permissions are unavailable.');
  }
  return {
    client, codeChallenge, redirectUri, scope, resource: product.resource, nonce: null,
    dpopJkt: c.req.query('dpop_jkt') ?? null, state: c.req.query('state') ?? null,
  };
};

export const allowsAssistantToken = (options: { assistants?: OAuthAssistants }, client: OauthClientRecord,
  grant: { scope: string; resource?: string | null }): boolean => !isDynamicAssistant(client.clientId) ||
    options.assistants?.allowsGrant(client, grant.resource, grant.scope) === true;
