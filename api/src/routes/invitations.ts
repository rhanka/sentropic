import { createRequireServiceAuth, type ServiceAuthPorts } from '@sentropic/mcp-auth/hono';
import { Hono, type Context, type MiddlewareHandler, type Next } from 'hono';

import { parseInviteProductBindings } from '../services/identity/cm-invite-bindings';
import { assertPlatformInviterEntitled } from '../services/identity/cm-invite-authority';
import { issuePlatformInvitation } from '../services/identity/cm-invite-store';
import { INVITE_READ_MINUTE_CAP, readPlatformInvitation } from '../services/identity/cm-invite-status';
import { INVITE_REVOKE_HOUR_CAP, revokePlatformInvitation } from '../services/identity/cm-invite-revoke';
import { hashInviteAddress, reserveInviteQuota } from '../services/identity/cm-invite-quotas';
import { InviteHttpError, parseIdempotencyKey, parseInviteBody } from '../services/identity/cm-invite-validation';
import { runCmIdentityRead, runCmIdentityWrite, withSerializationRetry } from '../services/identity/cm-transaction';
import { getSentropicOAuthPorts, resolveOAuthServiceIssuer, resolveOAuthServiceResource } from './auth/oauth';

/** Product scope a Pages server needs to invite. */
export const INVITE_PRODUCT_SCOPE = 'invitations:issue';
/** Platform invitation route: `POST`/`GET`/`DELETE R` (handlers land in N14/N16/N17). */
export const INVITATIONS_BASE_PATH = '/api/v1/invitations';

const deny = (c: Context, code: 'invalid_token' | 'invalid_request' | 'forbidden',
  status: 400 | 401 | 403) => c.json({ error: { code } }, status, { 'Cache-Control': 'no-store' });

/** Dispatch 401s carry the guard envelope: code, message and a Bearer
 * `WWW-Authenticate` challenge, with the guard's own wording. */
const denyAuth = (c: Context, message: string): Response => c.json(
  { error: { code: 'invalid_token', message } }, 401,
  { 'Cache-Control': 'no-store',
    'WWW-Authenticate': `Bearer error="invalid_token", error_description="${message}"` });

/** Dispatch rule (Decision 3, frozen order). An `Authorization` header takes the
 * platform branch; without one the path answers 401 (no session branch until
 * W1b). `Cookie`/`Origin` are refused before the scheme is even read, then
 * Bearer and DPoP schemes reach the guard, which owns DPoP proofs (r5 Low 5:
 * DPoP-bound tokens are accepted as the guard behaves); anything else is
 * refused here. Every response sets `Cache-Control: no-store`. */
const dispatchPlatform = async (c: Context, next: Next): Promise<Response | void> => {
  const authorization = c.req.header('authorization');
  if (!authorization) return denyAuth(c, 'Authorization header is required.');
  if (c.req.header('cookie') !== undefined || c.req.header('origin') !== undefined) {
    return deny(c, 'invalid_request', 400);
  }
  const scheme = authorization.split(/\s+/, 1)[0];
  if (scheme !== 'Bearer' && scheme !== 'DPoP') return denyAuth(c, 'Unsupported authorization scheme.');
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
 * route, with no namespace registry entry. `POST` landed in N14, `GET` lands
 * here in N16; `DELETE` follows in N17. */
export function createProductInvitationsRouter(): Hono {
  const router = new Hono();
  router.use('/*', dispatchPlatform, requireInviteService, requireInviteBinding);
  router.post('/', handlePostInvitation);
  router.get('/:id', handleGetInvitation);
  router.delete('/:id', handleDeleteInvitation);
  return router;
}

/** `DELETE R/{id}`: the issuing client revokes, idempotently. An empty body
 * is required; unknown, malformed and foreign IDs answer `404 not_found`, a
 * granted invitation `409 grant_committed`, an ended one `204` unchanged. */
async function handleDeleteInvitation(c: Context): Promise<Response> {
  try {
    const invitationId = c.req.param('id');
    if (invitationId === undefined || !INVITATION_ID.test(invitationId)) {
      return c.json({ error: { code: 'not_found' } }, 404, { 'Cache-Control': 'no-store' });
    }
    if ((await c.req.text()).length > 0) {
      return c.json({ error: { code: 'invalid_request' } }, 400, { 'Cache-Control': 'no-store' });
    }
    const client = (c.get as (key: string) => unknown)('serviceClient') as { clientId: string };
    const nowMs = Date.now();
    const hourStart = Math.floor(nowMs / 3_600_000) * 3_600_000;
    // The revoke quota commits before the outcome is known, so a 404 or 409
    // still counts the attempt instead of rolling the reservation back.
    await withSerializationRetry(() => runCmIdentityWrite((tx) =>
      reserveInviteQuota((text, values) => tx.hostTransaction.query(text, values),
        `client-revoke:${client.clientId}:${hourStart}`,
        hourStart, hourStart + 3_600_000, INVITE_REVOKE_HOUR_CAP, nowMs)));
    await withSerializationRetry(() => runCmIdentityWrite(async (tx) =>
      revokePlatformInvitation({
        query: (text, values) => tx.hostTransaction.query(text, values),
        appendAudit: (event) => tx.stores.audit.append(event),
      }, { invitationId, clientId: client.clientId, nowMs })));
    return c.body(null, 204, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return inviteErrorResponse(c, error);
  }
}

/** The route error envelope: code from the domain error, `Retry-After` when
 * the error carries one, `unavailable` for anything unexpected. */
const inviteErrorResponse = (c: Context, error: unknown): Response => {
  if (error instanceof InviteHttpError) {
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (error.retryAfterSec !== null) headers['Retry-After'] = String(error.retryAfterSec);
    return c.json({ error: { code: error.code } }, error.status, headers);
  }
  return c.json({ error: { code: 'unavailable' } }, 503, { 'Cache-Control': 'no-store' });
};

const INVITATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `GET R/{id}`: the issuing client reads its invitation with computed status.
 * Unknown, malformed and foreign IDs all answer `404 not_found`. */
async function handleGetInvitation(c: Context): Promise<Response> {
  try {
    const invitationId = c.req.param('id');
    if (invitationId === undefined || !INVITATION_ID.test(invitationId)) {
      return c.json({ error: { code: 'not_found' } }, 404, { 'Cache-Control': 'no-store' });
    }
    const client = (c.get as (key: string) => unknown)('serviceClient') as { clientId: string };
    const nowMs = Date.now();
    const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
    // The read quota commits before the outcome is known, so a 404 still
    // counts the attempt instead of rolling the reservation back.
    await withSerializationRetry(() => runCmIdentityWrite((tx) =>
      reserveInviteQuota((text, values) => tx.hostTransaction.query(text, values),
        `client-read:${client.clientId}:${minuteStart}`,
        minuteStart, minuteStart + 60_000, INVITE_READ_MINUTE_CAP, nowMs)));
    // Pure select: a read transaction avoids the writer gate and the
    // serializable write pressure at the 300/minute read cap.
    const result = await withSerializationRetry(() => runCmIdentityRead(async (tx) =>
      readPlatformInvitation({
        query: (text, values) => tx.hostTransaction.query(text, values),
      }, { invitationId, clientId: client.clientId, nowMs })));
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return inviteErrorResponse(c, error);
  }
}

/** `POST R`: idempotent issue with supersession, audited. Authority, quotas,
 * receipt, supersession, invitation and mail job commit in one retried
 * transaction. */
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
      // The address lock comes first, like account registration takes it.
      await tx.lockEmail(body.email);
      const { accountId } = await assertPlatformInviterEntitled({
        lockSubject: (id) => tx.lockSubject(id),
        findAccount: (id) => tx.stores.accounts.findAccount(id),
        findProfile: (id) => tx.custody.profiles.find(id),
      }, { iss: body.inviterIss, sub: body.inviterSub }, issuer);
      return issuePlatformInvitation({
        query: (text, values) => tx.hostTransaction.query(text, values),
        appendAudit: (event) => tx.stores.audit.append(event),
        lockSubject: (subjectId) => tx.lockSubject(subjectId),
        findAccountByEmail: (email) => tx.stores.accounts.findAccountByEmail(email),
        setAccountStatus: (userId, status, at) => tx.stores.accounts.setAccountStatus(userId, status, at),
        setGlobalRole: (userId, role, at) => tx.stores.accounts.setGlobalRole(userId, role, at),
        findProfile: (userId) => tx.custody.profiles.find(userId),
        putProfile: (record) => tx.custody.profiles.put(record),
        advanceRevision: (userId, at) => tx.advanceSubjectRevision(userId, at, false),
      }, { issuerIss: issuer, issuerSub: accountId, clientId: client.clientId,
        email: body.email, locale: body.locale, idemKey, nowMs: Date.now() });
    }, {
      // The pair quota is covered by both the inviter and recipient keys.
      // Keep keys independent of time buckets while requests wait to begin.
      admissionKeys: [
        `invite:client:${client.clientId}`,
        `invite:inviter:${body.inviterSub}`,
        `invite:recipient:${hashInviteAddress(body.email)}`,
      ],
    }));
    return c.json(result, 202, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return inviteErrorResponse(c, error);
  }
}
