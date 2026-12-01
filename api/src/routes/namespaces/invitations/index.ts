import { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { logger } from '../../../logger';
import { requireAuth } from '../../../middleware/auth';
import { getInviteManagement, InviteHttpError, issueWorkspaceInvitation, parseIdempotencyKey, revokeInviteOffer,
  validateInviteIssueBody } from '../../../services/identity/cm-invite-store';
import { admitsInviteBrowserOrigin } from '../../../services/identity/cm-invite-origin';
import { resolveCmTenantAuthoritatively } from '../../../services/identity/cm-tenancy';

const checkBrowserOrigin = (c: { req: { header(name: string): string | undefined } }): void => {
  if (!admitsInviteBrowserOrigin({
    origin: c.req.header('Origin'),
    fetchSite: c.req.header('Sec-Fetch-Site'),
    forwardedProto: c.req.header('X-Forwarded-Proto'),
    host: c.req.header('Host'),
  })) {
    throw new InviteHttpError(403, 'forbidden');
  }
};

export const INVITATION_PATHS = ['/invitations', '/invitations/:id'] as const;

export const productInvitationsModule: ClusterMeshHonoNamespaceModule = {
  namespace: '/invitations',
  enabled: true,
  createRouter() {
    const router = new Hono();
    router.use('/invitations', requireAuth);
    router.use('/invitations/:id', requireAuth);
    router.onError((error, c) => {
      c.header('Cache-Control', 'no-store');
      if (error instanceof InviteHttpError) {
        if (error.status === 429 && error.retryAfterSec !== null) {
          c.header('Retry-After', String(error.retryAfterSec));
        }
        return c.json({ error: { code: error.code } }, error.status);
      }
      logger.error({ route: 'POST /invitations', errorType: error instanceof Error ? error.name : 'unknown' },
        'invite route failure');
      return c.json({ error: { code: 'unavailable' } }, 503);
    });
    router.post('/invitations', async c => {
      c.header('Cache-Control', 'no-store');
      checkBrowserOrigin(c);
      const contentType = c.req.header('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        return c.json({ error: { code: 'unsupported_media_type' } }, 415);
      }
      const idemKey = parseIdempotencyKey(c.req.header('Idempotency-Key'));
      const body = validateInviteIssueBody(await c.req.json().catch(() => null));
      const resolved = await resolveCmTenantAuthoritatively(
        { workspaceId: body.workspace, userId: c.get('user').userId }).catch(() => ({ error: 'unknown' as const }));
      if ('error' in resolved) throw new InviteHttpError(403, 'forbidden');
      const result = await issueWorkspaceInvitation({
        actorSub: c.get('user').userId, body, idemKey, tenantId: resolved.tenantId, nowMs: Date.now() });
      return c.json(result, 202);
    });
    router.get('/invitations/:id', async c => {
      c.header('Cache-Control', 'no-store');
      checkBrowserOrigin(c);
      const view = await getInviteManagement({
        actorSub: c.get('user').userId, invitationId: c.req.param('id'), nowMs: Date.now() });
      return c.json(view, 200);
    });
    router.delete('/invitations/:id', async c => {
      c.header('Cache-Control', 'no-store');
      checkBrowserOrigin(c);
      await revokeInviteOffer({
        actorSub: c.get('user').userId, invitationId: c.req.param('id'), nowMs: Date.now() });
      return c.body(null, 204);
    });
    return router;
  },
};
