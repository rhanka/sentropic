import type { IncomingMessage, ServerResponse } from 'node:http';
import { Hono } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { pageIdPattern, type createShell } from '../shell/svelte/host.ts';
import { errorFor, permissionsPolicy, rawCsp } from './router.ts';
import { linkRequestCancellation, sendResponse } from './stream-bridge.ts';

// Host classification and dispatch extracted from the standalone server so
// the same precedence (host, then site/raw) runs behind the mesh bridge.
export interface PagesRoute {
  req: IncomingMessage;
  origin: string;
  target: string;
  path: string;
  signal?: AbortSignal;
}

export type PagesRouteHandler = (route: PagesRoute, id: string) => Promise<Response>;

export interface PagesRequestHandlerDeps {
  shell: ReturnType<typeof createShell>;
  site: string;
  siteRoute: PagesRouteHandler;
  rawRoute: PagesRouteHandler;
  requireImport?: () => Promise<void>;
  log?: (message: string) => void;
}

export type PagesRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const hasForbiddenTargetChar = (target: string) =>
  [...target].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x20 || code === 0x7f;
  });

export function createPagesRequestHandler(deps: PagesRequestHandlerDeps): PagesRequestHandler {
  const { shell, site, siteRoute, rawRoute, requireImport, log = console.error } = deps;
  const siteHost = new URL(site).host;
  return async (req, res) => {
    const cancellation = linkRequestCancellation(req, res);
    try {
      const host = req.headersDistinct.host?.length === 1 ? req.headers.host : undefined;
      const rawId = host && shell.artifactId(host);
      const isSite = host === siteHost;
      const target = req.url ?? '';
      const path = target.split('?', 1)[0];
      const isPage = /^\/p\//.test(path) && pageIdPattern.test(path.slice(3));

      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Permissions-Policy', permissionsPolicy);
      if (rawId || isSite) res.setHeader('Content-Security-Policy', rawId ? rawCsp(site) : shell.csp(isPage ? path.slice(3) : undefined));

      let result: Response;
      try {
        if ((!rawId && !isSite) || !target.startsWith('/') || target.startsWith('//')
          || target.includes('\\') || target.includes('#') || hasForbiddenTargetChar(target)) {
          result = Response.json({ code: 'not_found' }, { status: 404 });
        } else if (rawId) {
          await requireImport?.();
          result = await rawRoute({ req, target, path, origin: shell.rawOrigin(rawId), signal: cancellation.signal }, rawId);
        } else {
          const logout = path === '/auth/logout' && req.method === 'POST';
          if (path !== '/healthz' && path !== '/readyz' && !logout) await requireImport?.();
          result = await siteRoute({ req, target, path, origin: site, signal: cancellation.signal }, '');
        }
      } catch (error) {
        result = errorFor(error);
      }
      // Only a fixed origin label and status: URLs and headers may carry credentials.
      if (result.status >= 500) log(`Pages ${rawId ? 'raw' : 'site'} request failed (${result.status})`);
      await sendResponse(req, res, result);
    } finally {
      cancellation.dispose();
    }
  };
}

// Sentinel understood by @hono/node-server: the native handler already owns
// the outgoing response, so the adapter must not write a second one.
export const RESPONSE_ALREADY_SENT: Response = new Response(null, {
  headers: { 'x-hono-already-sent': 'true' },
});

// The Pages router behind the mesh plugin assembly (design section 3.2).
// Requires @hono/node-server HttpBindings; host classification runs inside
// the request handler before authentication, dispatch or body consumption.
export function createPagesMeshRouter(deps: PagesRequestHandlerDeps): Hono {
  return createPagesMeshRouterFromHandler(createPagesRequestHandler(deps));
}

// The plugin contract mounts a default-env Hono; the Bindings typing is an
// internal detail of the catch-all handler below.
export function createPagesMeshRouterFromHandler(handler: PagesRequestHandler): Hono {
  const app = new Hono<{ Bindings: HttpBindings }>();
  app.all('/*', async (context) => {
    const incoming = context.env.incoming;
    const outgoing = context.env.outgoing;
    if (!incoming || !outgoing) {
      return Response.json({ code: 'internal_error' }, { status: 500 });
    }
    await handler(incoming, outgoing);
    return RESPONSE_ALREADY_SENT;
  });
  return app as unknown as Hono;
}
