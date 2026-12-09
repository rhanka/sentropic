import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import { createOAuthAuditMiddleware, type OAuthAuditEvent } from '@sentropic/auth-hono';
import { runCmAuthHttp } from '../../../src/routes/namespaces/auth/cm-http';
import { createOAuthIngressAudit } from '../../../src/routes/namespaces/oauth-ingress';

const harness = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../../../src/services/identity/cm-auth-runtime', () => ({
  withAppCmAuth: (operation: (runner: unknown) => Promise<unknown>) =>
    operation({ request: harness.run, authenticate: harness.run }),
}));
vi.mock('../../../src/services/identity/cm-host-scope', () => ({ assertCmHostHealthy: vi.fn() }));

type Audit = ReturnType<typeof createOAuthIngressAudit>;

/** Staged OAuth router with the real audit middleware on the token endpoint. */
const stagedRouter = (
  sink: (event: OAuthAuditEvent) => void,
  handler: (c: Context) => Response | Promise<Response>,
): Hono => {
  const router = new Hono();
  router.use('/oauth/token', createOAuthAuditMiddleware({ endpoint: 'token', logger: sink }));
  router.post('/oauth/token', handler);
  return router;
};

const unauditedRouter = (handler: (c: Context) => Response | Promise<Response>): Hono => {
  const router = new Hono();
  router.post('/oauth/token', handler);
  return router;
};

/**
 * Drives the real `runCmAuthHttp` the way the ingress `forward` does: the
 * router factory clears stale events per attempt and the staged event is
 * flushed once with the published final status.
 */
const driveTokenPost = async (audit: Audit, factory: () => Hono): Promise<Response> => {
  const app = new Hono();
  app.post('/oauth/token', (c) => runCmAuthHttp(c, null, () => audit.routerForAttempt(factory)));
  const response = await app.request('/oauth/token', {
    body: 'grant_type=refresh_token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    method: 'POST',
  });
  audit.flush(response.status);
  return response;
};

describe('OAuth ingress audit capture/flush', () => {
  beforeEach(() => {
    harness.run.mockImplementation(async (work) => work({}, { hostTransaction: {} }));
  });

  it('rewrites a staged success to the rolled-back 503 instead of logging a phantom success', async () => {
    const events: OAuthAuditEvent[] = [];
    const audit = createOAuthIngressAudit((event) => events.push(event));
    // The attempt stages a 200 with a refresh issued, then the commit
    // acknowledgement is lost: runCmAuthHttp answers 503.
    harness.run.mockImplementation(async (work) => {
      await work({}, { hostTransaction: {} });
      throw new Error('commit acknowledgement lost');
    });

    const response = await driveTokenPost(
      audit,
      () => stagedRouter(audit.sink, (c) => c.json({ refresh_token: 'staged-refresh', scope: 'openid' }, 200)),
    );

    expect(response.status).toBe(503);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      endpoint: 'token',
      method: 'POST',
      refresh_issued: false,
      status: 503,
    });
    // A second flush is a no-op: exactly one line per request.
    audit.flush(response.status);
    expect(events).toHaveLength(1);
  });

  it('drops a stale event when the final attempt emits nothing', async () => {
    const events: OAuthAuditEvent[] = [];
    const audit = createOAuthIngressAudit((event) => events.push(event));
    let factories = 0;
    // First attempt stages a 200; the final attempt runs a route without
    // audit middleware, so it emits nothing.
    harness.run.mockImplementation(async (work) => {
      await work({}, { hostTransaction: {} });
      return work({}, { hostTransaction: {} });
    });

    const response = await driveTokenPost(audit, () => {
      factories += 1;
      return factories === 1
        ? stagedRouter(audit.sink, (c) => c.json({ refresh_token: 'staged-refresh', scope: 'openid' }, 200))
        : unauditedRouter((c) => c.json({ error: 'invalid_grant' }, 400));
    });

    expect(factories).toBe(2);
    expect(response.status).toBe(400);
    expect(events).toHaveLength(0);
  });

  it('drops the staged event when no final response confirms the outcome', async () => {
    const events: OAuthAuditEvent[] = [];
    const audit = createOAuthIngressAudit((event) => events.push(event));
    audit.sink({
      time: new Date(0).toISOString(),
      endpoint: 'token',
      method: 'POST',
      status: 200,
      scopes: [],
      refresh_issued: true,
      duration_ms: 1,
    });

    // An exception escaping runCmAuthHttp leaves no confirmed outcome: the
    // staged success must not log as issued tokens that never committed.
    audit.flush(undefined);

    expect(events).toHaveLength(0);
  });
});
