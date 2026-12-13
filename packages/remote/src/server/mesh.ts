import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { Handler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { linkRequestCancellation, nodeToWebStream, sendResponse } from './stream-bridge.ts';

// Node/Fetch bridge for the remote namespace behind the mesh plugin (ported
// from the Pages M2 bridge). The relocated Remote root is a Hono app reached
// through `fetch`; this module is the native seam a host uses when the mesh
// mount is served by a Node request listener instead of `getRequestListener`.

export type RemoteRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export interface RemoteRoot {
  fetch(request: Request): Response | Promise<Response>;
}

function requestFrom(req: IncomingMessage, origin: string, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const method = req.method ?? 'GET';
  const target = new URL(req.url ?? '/', origin);
  const body = method === 'GET' || method === 'HEAD'
    ? undefined
    : nodeToWebStream(req as unknown as Readable);
  return new Request(target, {
    method,
    headers,
    signal,
    ...(body ? { body, duplex: 'half' } as RequestInit : {}),
  });
}

// Builds the native handler for the remote root. The cancellation signal is
// the request's own, so a handler that reads `c.req.raw.signal` observes the
// client going away, and a request body is streamed, never buffered.
export function createRemoteNodeHandler(root: RemoteRoot, options: { readonly origin?: string } = {}): RemoteRequestHandler {
  const origin = options.origin ?? 'http://remote.invalid';
  return async (req, res) => {
    const cancellation = linkRequestCancellation(req, res);
    try {
      const response = await root.fetch(requestFrom(req, origin, cancellation.signal));
      await sendResponse(req, res, response);
    } catch {
      // A failure before the response is committed is a bare 500; once the
      // response is streaming, sendResponse already destroyed both sides.
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { 'cache-control': 'no-store' });
        res.end();
      }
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

// The plugin contract mounts a default-env Hono; the Bindings typing is an
// internal detail of the bounded dispatchers below.
export function createRemoteMeshRouterFromHandler(
  handler: RemoteRequestHandler,
  claims: readonly string[],
): Hono {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const dispatch: Handler<{ Bindings: HttpBindings }> = async (context) => {
    const incoming = context.env.incoming;
    const outgoing = context.env.outgoing;
    if (!incoming || !outgoing) {
      return Response.json({ code: 'internal_error' }, { status: 500 });
    }
    await handler(incoming, outgoing);
    return RESPONSE_ALREADY_SENT;
  };
  // Only the prefixes this namespace declares are registered: the mesh mounts
  // several namespaces on one instance, so a root-mounted wildcard would claim
  // the neighbouring routes and make mutualized routing depend on registration
  // order (B4).
  for (const claim of claims) {
    if (claim === '/') {
      app.all('/*', dispatch);
      continue;
    }
    const prefix = claim.endsWith('/') ? claim.slice(0, -1) : claim;
    app.all(prefix, dispatch);
    app.all(`${prefix}/*`, dispatch);
  }
  return app as unknown as Hono;
}
