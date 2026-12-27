// SPDX-License-Identifier: Apache-2.0

import { createSiteLogin } from '../../../../packages/auth-hono/src/site-login/router.ts';
import type { SiteLoginPolicy } from '../../../../packages/auth-hono/src/site-login/types.ts';
import type { GamesLogin } from './ports.ts';

const refused = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign-in ended</title>' +
  '<h1>Sign-in ended</h1><p><a href="/">Back to games</a> · <a href="/auth/login">Try again</a></p></html>';

export function createGamesLogin(
  config: Pick<SiteLoginPolicy, 'publicOrigin' | 'meshId' | 'tenantId' | 'issuer' | 'clientId' | 'clientSecret' | 'sessionKey' | 'fetchImpl' | 'now'>,
  startedAt = Date.now(),
): GamesLogin {
  // Bind the durable store here after auth-hono 0.19.8 is available. See the Games README.
  const login = createSiteLogin({
    ...config, site: 'games', cookieName: '__Host-games_session', redirectUri: `${config.publicOrigin}/auth/callback`,
    requiredAcr: 'urn:sentropic:loa:bearer', requiredAmr: ['pwd'], requireAllowlist: false,
    sessionTtlSeconds: 7 * 24 * 60 * 60, stepUpInitiation: 'programmatic',
  });
  login.router.onError(() => new Response(null, { status: 500 }));

  const readSession: GamesLogin['readSession'] = async (request) => {
    const session = await login.readSession(request);
    return session?.userId && session.issuedAt >= startedAt ? session : null;
  };

  return {
    readSession,
    async route(request) {
      const url = new URL(request.url);
      if (url.pathname === '/auth/login') {
        const paths = url.searchParams.getAll('return_to');
        const path = paths[0] ?? '';
        if (paths.length !== 1 || !path.startsWith('/') || /[^\x21-\x7e]|[%\\]|\/\/|(?:^|\/)\.{1,2}(?:[/?#]|$)/u.test(path)) {
          url.searchParams.set('return_to', '/');
          request = new Request(url, request);
        }
      }
      if (url.pathname === '/auth/logout' && request.method === 'POST' && !await readSession(request)) {
        return new Response(JSON.stringify({ code: 'unauthenticated', message: 'Sign-in required' }), {
          status: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }
      const result = await login.router.fetch(request);
      if (url.pathname !== '/auth/callback' || result.status < 400) return result;
      const headers = new Headers(result.headers);
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      return new Response(refused, { status: result.status, headers });
    },
  };
}
