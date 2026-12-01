import { createRequireServiceAuth, type ServiceAuthPorts } from '@sentropic/mcp-auth/hono';
import { Hono, type Context, type MiddlewareHandler, type Next } from 'hono';

import { parseInviteProductBindings } from '../services/identity/cm-invite-bindings';
import { assertPlatformInviterEntitled } from '../services/identity/cm-invite-authority';
import { issuePlatformInvitation } from '../services/identity/cm-invite-store';
import { InviteHttpError, parseIdempotencyKey, parseInviteBody } from '../services/identity/cm-invite-validation';
import { runCmIdentityWrite, withSerializationRetry } from '../services/identity/cm-transaction';
import { getSentropicOAuthPorts, resolveOAuthServiceIssuer, resolveOAuthServiceResource } from './auth/oauth';

/** Product scope a Pages server needs to invite. */
export const INVITE_PRODUCT_SCOPE = 'invitations:issue';
/** Platform invitation route: `POST`/`GET`/`DELETE R` (handlers land in N14/N16/N17). */
export const INVITATIONS_BASE_PATH = '/api/v1/invitations';

const deny = (c: Context, code: 'invalid_token' | 'invalid_request' | 'forbidden',
  status: 400 | 401 | 403) => c.json({ error: { code } }, status, { 'Cache-Control': 'no-store' });

/** Dispatch rule (Decision 3, frozen order). An `Authorization` header takes the
 * platform branch; without one the path answers 401 (no session branch until
 * W1b). Bearer and DPoP schemes reach the guard, which owns DPoP proofs (r5
 * Low 5: DPoP-bound tokens are accepted as the guard behaves); anything else is
 * refused here. `Cookie`/`Origin` beside a bearer is refused before any token
 * work. Every response sets `Cache-Control: no-store`. */
const dispatchPlatform = async (c: Context, next: Next): Promise<Response | void> => {
  const authorization = c.req.header('authorization');
  if (!authorization) return deny(c, 'invalid_token', 401);
  const scheme = authorization.split(/\s+/, 1)[0];
  if (scheme !== 'Bearer' && scheme !== 'DPoP') return deny(c, 'invalid_token', 401);
  if (c.req.header('cookie') !== undefined || c.req.header('origin') !== undefined) {
    return deny(c, 'invalid_request', 400);
  }
  c.header('Cache-Control', 'no-store');
  await next();
};

const inviteServiceAuthPorts = (): ServiceAuthPorts => {
  const ports = getSentropicOAuthPorts();
  return {
    clock: ports.clock,
    dpopReplay: { recordDpopJti: ports.oauthStateStore.recordDpopJti },
    jwks: ports.jwks,
  };
};

const requireInviteService: MiddlewareHandler = (c, next) => createRequireServiceAuth({
  issuer: resolveOAuthServiceIssuer(c.req.raw),
  ports: inviteServiceAuthPorts(),
  requiredScopes: [INVITE_PRODUCT_SCOPE],
  resource: resolveOAuthServiceResource(c.req.raw),
})(c, next);

/** Default-deny product binding, resolved per request so rotation and unbinding
 * take effect at once. The verified entry address is stored for the handlers. */
const requireInviteBinding: MiddlewareHandler = async (c, next) => {
  const client = (c.get as (key: string) => unknown)('serviceClient') as { clientId?: unknown } | undefined;
  const bindings = parseInviteProductBindings(process.env.INVITE_PRODUCT_BINDINGS_JSON);
  const binding = typeof client?.clientId === 'string' ? bindings.get(client.clientId) : undefined;
  if (!binding) return deny(c, 'forbidden', 403);
  c.set('inviteBinding', binding);
  await next();
};

/** Guarded platform router, mounted directly on the app like the builder
 * route, with no namespace registry entry. `POST` lands here in N14; `GET`
 * and `DELETE` follow in N16/N17. */
export function createProductInvitationsRouter(): Hono {
  const router = new Hono();
  router.use('/*', dispatchPlatform, requireInviteService, requireInviteBinding);
  router.post('/', handlePostInvitation);
  return router;
}

/** `POST R`: idempotent issue with supersession, audited. Authority, receipt,
 * supersession, invitation and mail job commit in one retried transaction
 * (quotas join the same transaction in N15). */
async function handlePostInvitation(c: Context): Promise<Response> {
  try {
    if (!c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: { code: 'unsupported_media_type' } }, 415, { 'Cache-Control': 'no-store' });
    }
    const raw = await c.req.json().catch(() => null);
    const issuer = resolveOAuthServiceIssuer(c.req.raw);
    const body = parseInviteBody(raw, issuer);
    const idemKey = parseIdempotencyKey(c.req.header('idempotency-key'));
    const client = (c.get as (key: string) => unknown)('serviceClient') as { clientId: string };
    const result = await withSerializationRetry(() => runCmIdentityWrite(async (tx) => {
      const { accountId } = await assertPlatformInviterEntitled({
        lockSubject: (id) => tx.lockSubject(id),
        findAccount: (id) => tx.stores.accounts.findAccount(id),
        findProfile: (id) => tx.custody.profiles.find(id),
      }, { iss: body.inviterIss, sub: body.inviterSub }, issuer);
      return issuePlatformInvitation({
        query: (text, values) => tx.hostTransaction.query(text, values),
        appendAudit: (event) => tx.stores.audit.append(event),
      }, { issuerIss: issuer, issuerSub: accountId, clientId: client.clientId,
        email: body.email, locale: body.locale, idemKey, nowMs: Date.now() });
    }));
    return c.json(result, 202, { 'Cache-Control': 'no-store' });
  } catch (error) {
    if (error instanceof InviteHttpError) {
      const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
      if (error.retryAfterSec !== null) headers['Retry-After'] = String(error.retryAfterSec);
      return c.json({ error: { code: error.code } }, error.status, headers);
    }
    return c.json({ error: { code: 'unavailable' } }, 503, { 'Cache-Control': 'no-store' });
  }
}
