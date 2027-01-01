import { randomBytes } from 'node:crypto';
import type { SiteLoginHandle } from '@sentropic/auth-hono/site-login';
import type { Hono } from 'hono';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import { remoteMounts } from '../ports/remote.ts';
import type { SiteLoginPort } from '../ports/remote.ts';

/**
 * Structural contract matching `@sentropic/auth-hono/site-login` (`0.19.0`)
 * without importing the package ahead of publication.
 */
export interface SiteLoginBackend {
  mount(root: Hono, routes: typeof remoteMounts.siteLogin): void;
  authorizeWebSocket(request: Request): Promise<BrowserSession | null>;
  authorizeRequest?(request: Request): Promise<BrowserSession | null>;
  readSessionForRestriction?: SiteLoginHandle['readSessionForRestriction'];
  /** Returns `false` for fail-closed placeholder backends so `/readyz` fails 503. */
  isAvailable?(): boolean | Promise<boolean>;
}

export interface SiteLoginAdapterOptions {
  readonly backend?: SiteLoginBackend;
  readonly origin: string;
  readonly cookieName: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly audit: BrokerAudit;
  readonly kill?: (options: { readonly orderId: string; readonly revokeKey: boolean; readonly siteSessionId: string }) =>
    Promise<KillWireResult | void> | KillWireResult | void;
  readonly onLogout?: (siteSessionId: string, expiresAt: number) => void;
  /** Set true when control routes mount `/api/v1/kill` separately. */
  readonly mountKillRoute?: boolean;
}

/**
 * §4.3.3: the kill answer reports local fencing, confirmed persistence and the
 * workstation acknowledgement separately. `stateGeneration` is serialized as
 * a decimal string on the wire.
 */
export interface KillWireResult {
  readonly code?: 'order-lifted' | 'order-conflict';
  readonly fenced: boolean;
  readonly persisted: boolean;
  readonly enforced?: boolean;
  /** Present only for removal, which sends a workstation kill. */
  readonly workstationAcked?: boolean;
  readonly stateGeneration: string | null;
}

export interface SiteLoginAdapter extends SiteLoginPort<Hono, BrowserSession> {
  verifyOwnerSession(request: Request): Promise<BrowserSession | null>;
  readOwnerSessionForRestriction: SiteLoginHandle['readSessionForRestriction'];
  isAvailable(): boolean | Promise<boolean>;
}

export const killPath = '/api/v1/kill';

export function singleCookie(request: Request, name: string): boolean {
  const raw = request.headers.get('cookie');
  if (!raw) return false;
  const matches = raw.split(';').map((part) => part.trim())
    .filter((part) => part.split('=', 1)[0] === name);
  return matches.length === 1 && matches[0].length > name.length + 1 && matches[0][name.length] === '=';
}

/**
 * Fail-closed placeholder backend used until `@sentropic/auth-hono/site-login`
 * is injected at startup. Never authenticates any request or socket and
 * reports `isAvailable() === false` so `/readyz` and `/startupz` return 503.
 */
export function createUnavailableSiteLoginBackend(): SiteLoginBackend {
  return {
    isAvailable: () => false,
    mount(root, routes) {
      root.all(routes.path + '/*', () => new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } }));
    },
    authorizeWebSocket: async () => null,
    authorizeRequest: async () => null,
  };
}

/**
 * Adapts a `SiteLoginBackend` to `SiteLoginPort<Hono, BrowserSession>`,
 * enforces Monday single-owner tenant scoping, wires `POST /auth/logout`
 * unconditionally to `onLogout`, and optionally mounts fail-open `POST /api/v1/kill`.
 */
export function createSiteLoginAdapter(options: SiteLoginAdapterOptions): SiteLoginAdapter {
  const backend = options.backend ?? createUnavailableSiteLoginBackend();
  const mountKillRoute = options.mountKillRoute ?? true;

  function isOwner(session: Pick<BrowserSession, 'meshId' | 'tenantId' | 'userId'>): boolean {
    return session.meshId === options.meshId && session.tenantId === options.tenantId &&
      session.userId === options.ownerUserId;
  }

  async function readOwnerSessionForRestriction(request: Request) {
    if (!singleCookie(request, options.cookieName)) return null;
    const result = await backend.readSessionForRestriction?.(request);
    return result && isOwner(result.session) ? result : null;
  }

  async function verifyOwnerSession(request: Request): Promise<BrowserSession | null> {
    if (!singleCookie(request, options.cookieName)) return null;
    try {
      const resolver = backend.authorizeRequest ?? backend.authorizeWebSocket;
      const session = await resolver(request);
      return session && isOwner(session) ? session : null;
    } catch {
      return null;
    }
  }

  return {
    verifyOwnerSession,
    readOwnerSessionForRestriction,
    isAvailable: () => backend.isAvailable?.() ?? true,

    mount(root, routes) {
      // S3 / Review #5: unconditionally propagate `POST /auth/logout` to broker.logout()
      // even when audit, step-up, or PostgreSQL are unavailable.
      root.use(routes.path + '/logout', async (context, next) => {
        if (context.req.method === 'POST') {
          const request = context.req.raw;
          if (request.headers.get('origin') !== options.origin) {
            options.audit.record('upgrade-refused');
            return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
          }
          if (options.onLogout) {
            const session = await verifyOwnerSession(request);
            if (session) {
              try { options.onLogout(session.siteSessionId, session.expiresAt); } catch { /* Best-effort teardown. */ }
            }
          }
        }
        await next();
      });

      backend.mount(root, routes);

      if (mountKillRoute && options.kill) {
        const kill = options.kill;
        root.post(killPath, async (context) => {
          const request = context.req.raw;
          if (request.headers.get('origin') !== options.origin) {
            options.audit.record('upgrade-refused');
            return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
          }
          const session = backend.readSessionForRestriction
            ? (await readOwnerSessionForRestriction(request))?.session
            : await verifyOwnerSession(request);
          if (!session) {
            options.audit.record('upgrade-refused');
            return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
          }
          const validOrder = (value: unknown) =>
            typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/u.test(value) ? value : undefined;
          let id = validOrder(request.headers.get('Idempotency-Key'));
          let revokeRequested = false;
          try {
            const text = await request.text();
            if (text.trim().length > 0) {
              const parsed = JSON.parse(text) as Record<string, unknown>;
              revokeRequested = parsed.revokeKey === true;
              id ??= validOrder(parsed.orderId);
            }
          } catch {
            // Malformed optional body never blocks emergency kill.
          }
          // S3 / Review #5: kill runs OUTSIDE health.runMutation so outages never block it.
          // Older pages omit the ID. Mint it once at intake, including for
          // a malformed optional body, and use it for every database retry.
          const orderId = id ?? randomBytes(16).toString('base64url');
          // An old tab may still offer key removal. Always cut the site immediately.
          const stopping = kill({ orderId, revokeKey: false, siteSessionId: session.siteSessionId });
          if (revokeRequested) {
            // Own outcome ID so retries cannot duplicate this event or mask the stop's outcome.
            void options.audit.record('revoke-request-ignored', 1, {
              orderId, opId: 'revoke:' + orderId, phase: 'outcome', outcome: 'refused',
            });
          }
          const { workstationAcked: _, ...body }: KillWireResult = await stopping ?? {
            fenced: true, persisted: false, stateGeneration: null,
          };
          const status = body.code ? 409 : body.persisted && body.enforced !== false ? 200 : 503;
          return new Response(JSON.stringify({ ...body, orderId, ok: status === 200,
            // Older pages send no order ID and reject a stop receipt without this boolean.
            ...(id === undefined && { workstationAcked: false }),
            ...(status === 503 && { code: 'stop-pending' }) }), {
            status,
            headers: {
              ...(status === 503 && { 'Retry-After': '2' }),
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        });
      }
    },

    async authorizeWebSocket(request) {
      if (request.headers.get('origin') !== options.origin) return null;
      if (!singleCookie(request, options.cookieName)) return null;
      try {
        const session = await backend.authorizeWebSocket(request);
        return session && isOwner(session) ? session : null;
      } catch {
        return null;
      }
    },
  };
}
