import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { withAssistantUi } from './assistant-authorization.js';
import { oauthJsonError } from './http-utils.js';
import type { CreateOAuthRouterOptions } from './router.js';
import { resolveOAuthSession } from './session-resolver.js';

export interface OAuthConnectionKey { client: string; resource: string | null }
export interface OAuthConnection extends OAuthConnectionKey {
  name: string;
  returnUris: string[];
  scopes: string[];
  agreedAt: string;
}

export interface OAuthConnectionsStore {
  list(userId: string): Promise<OAuthConnection[]>;
  cut(userId: string, key: OAuthConnectionKey): Promise<void>;
}

export const connectionBodyLimit = bodyLimit({
  maxSize: 4096,
  onError: (c) => oauthJsonError(c, 413, 'invalid_request', 'A connection request holds at most 4096 bytes.'),
});

export const connectionHandler = (options: CreateOAuthRouterOptions, store: OAuthConnectionsStore, cut: boolean) =>
  async (c: Context): Promise<Response> => {
    c.header('Cache-Control', 'no-store');
    const consentUrl = new URL(withAssistantUi(options).consentUrl ?? '/auth/oauth/consent', c.req.url);
    if (c.req.header('origin') !== consentUrl.origin) {
      return oauthJsonError(c, 403, 'access_denied', 'Connections must be managed from the consent site.');
    }
    const session = await resolveOAuthSession(c.req.raw, options.ports);
    if (!session) return oauthJsonError(c, 401, 'login_required', 'A valid user session is required.');
    const refuse = (reason: string) => oauthJsonError(c, 400, 'invalid_request', reason);
    if (new URL(c.req.url).search) return refuse('A connection request takes no query string.');
    const body = cut ? await c.req.json<OAuthConnectionKey>().catch(() => null) : null;
    // A Node server gives every POST a body stream, even an empty one: count its bytes instead of testing that it exists.
    if (!cut && (await c.req.arrayBuffer()).byteLength > 0) return refuse('Listing connections takes no request body.');
    if (cut && (!body || Object.keys(body).length !== 2 || typeof body.client !== 'string' ||
        (body.resource !== null && typeof body.resource !== 'string'))) {
      return refuse('Cutting a connection takes exactly "client" (text) and "resource" (text or null).');
    }
    if (body) {
      await store.cut(session.user.id, body);
      return c.body(null, 204);
    }
    const connections = await store.list(session.user.id);
    return c.json({ connections: connections.map(connection => ({
      ...connection, product: options.assistants?.product(connection.resource)?.name ?? connection.resource,
    })), accessTokenTtlSeconds: options.accessTokenTtlSeconds ?? 3600 });
  };
