import type { MiddlewareHandler } from 'hono';

// Let the IdP screens handle a late 400 before leaving the current page.
// The OAuth handler still validates the continuation and chooses the redirect.
export const oauthWebResume: MiddlewareHandler = async (c, next) => {
  await next();
  if (
    c.req.method !== 'GET' ||
    !c.req.query('continue') ||
    c.req.header('X-IdP-Web-Resume') !== '1' ||
    c.res.status !== 302 ||
    !c.res.headers.has('Location')
  ) return;

  const headers = new Headers(c.res.headers);
  headers.set('Cache-Control', 'no-store');
  c.res = new Response(null, { status: 200, headers });
};
