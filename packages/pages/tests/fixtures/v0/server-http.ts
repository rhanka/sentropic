import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request, type Agent, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { readerLinkScript } from '../../../server/reader-links.ts';
import { readerHeaderScript } from '../../../server/reader-header-script.ts';

export const site = 'https://preprod.pages.sent-tech.ca';
export const rawBase = 'preprod.pages.sent-tech.ca';
export const nonceName = '__Host-artifacts_nonce';
export const grantName = '__Host-artifacts_grant';

/** Remove the two inline reader scripts, which every page carries once. */
export function withoutLinkScript(served: string, origin = site, headerAssets?: string) {
  for (const [name, script] of [['link', readerLinkScript(origin)], ['header', readerHeaderScript(origin, headerAssets)]]) {
    const parts = served.split(script);
    assert.equal(parts.length, 2, `expected exactly one inline reader ${name} script`);
    served = parts.join('');
  }
  return served;
}

type Options = {
  host?: string;
  method?: string;
  headers?: OutgoingHttpHeaders;
  body?: string | Uint8Array | Iterable<Uint8Array>;
  timeoutMs?: number;
};

export function client(port: number) {
  return (path: string, { host = new URL(site).host, method = 'GET', headers, body, timeoutMs = 5000 }: Options = {}) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, agent: false, headers: { Host: host, ...headers } }, (res) => {
        res.setEncoding('utf8');
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`Pages HTTP fixture timed out: ${method} ${path.split('?', 1)[0]}`)));
      req.on('error', reject);
      if (typeof body === 'string' || body instanceof Uint8Array) req.end(body);
      else if (body) {
        // Respect backpressure so an oversized upload need not be buffered in the client either.
        const chunks = body[Symbol.iterator]();
        function write() {
          if (req.destroyed) return;
          for (let next = chunks.next(); !next.done; next = chunks.next()) {
            if (!req.write(next.value)) return void req.once('drain', write);
          }
          req.end();
        }
        write();
      } else req.end();
    });
}

export type Client = ReturnType<typeof client>;
export const sameOrigin = (origin: string) => ({ Origin: origin, 'Sec-Fetch-Site': 'same-origin' });

export function cookie(headers: IncomingHttpHeaders, name: string) {
  const value = headers['set-cookie']?.find((entry) =>
    entry.startsWith(`${name}=`) || (name === nonceName && entry.startsWith(`${name}_`)));
  assert.ok(value, `Missing cookie ${name}`);
  assert.doesNotMatch(value, /;\s*Domain=/i);
  return value.split(';', 1)[0];
}

export async function signIn(call: Client, authorize: (url: URL) => Promise<URL>, returnTo = '/') {
  const login = await call(`/auth/login?${new URLSearchParams({ return_to: returnTo })}`);
  assert.equal(login.status, 302);
  const callback = await authorize(new URL(login.headers.location!));
  const signed = await call(callback.pathname + callback.search, {
    headers: { Cookie: cookie(login.headers, '__Host-pages_preauth') },
  });
  assert.equal(signed.status, 302);
  assert.equal(signed.headers.location, returnTo);
  assert.match(signed.headers['set-cookie']![0], /__Host-pages_preauth=;.*Max-Age=0/);
  return cookie(signed.headers, '__Host-pages_session');
}

export const testHtml = '<!doctype html><title>Pages smoke</title><h1>Release served by the raw host</h1>';

export async function publishAndRead(call: Client, session: string, html = testHtml, expectedHtml = html) {
  const published = await call('/upload/publish?title=Pages+smoke', {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'text/html' }, body: html,
  });
  assert.equal(published.status, 201, published.body);
  const { artifactId, url } = JSON.parse(published.body);
  assert.equal(url, site + '/p/' + artifactId);
  return readPublishedPage(call, session, artifactId, { expectedHtml, grantConsent: true });
}

export async function readPublishedPage(call: Client, session: string, artifactId: string, {
  selector = artifactId, channel = 'stable', expectedHtml = testHtml, grantConsent = false, documentStatus = 302, origin = site,
  headerAssets = undefined as string | undefined,
} = {}) {
  const siteHeaders = { ...sameOrigin(origin), Cookie: session };
  const post = (path: string, body: object) => call(path, {
    method: 'POST', headers: { ...siteHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const host = `${selector}.${new URL(origin).hostname}`;
  const targetOrigin = `https://${host}`;
  const page = await call(`/p/${selector}`, { headers: { Cookie: session } });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes(`data-artifact-id="${selector}"`));
  assert.ok(String(page.headers['content-security-policy']).includes(`frame-src ${targetOrigin};`));
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none';/);
  const gatePath = `/reader-gate?pageId=${selector}`;
  const gate = await call(gatePath, { headers: { Cookie: session } });
  const { consentRequired, releaseId } = JSON.parse(gate.body);
  assert.equal(consentRequired, grantConsent);
  const activate = (nonce: string) => post('/reader-activation', {
    artifactId, releaseId, targetOrigin, channel, nonce,
  });
  if (grantConsent) {
    assert.equal((await activate('a'.repeat(43))).status, 403);
    assert.equal((await post('/reader-consents/grant', { pageId: selector, releaseId })).status, 204);
  }
  assert.equal(JSON.parse((await call(gatePath, { headers: { Cookie: session } })).body).consentRequired, false);
  assert.equal((await call('/index.html', { host })).status, 404);
  const bridge = await call('/_reader/bridge', { host, headers: { 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(bridge.status, 200);
  assert.match(bridge.body, /\/_reader\/bridge\.js/);
  const nonceResponse = await call('/_reader/nonce', { host });
  const nonceCookie = cookie(nonceResponse.headers, nonceName);
  assert.match(nonceResponse.headers['set-cookie']![0], /Secure; HttpOnly; Path=\/; SameSite=None; Partitioned; Max-Age=55/);
  const ticket = await activate(JSON.parse(nonceResponse.body).nonce);
  assert.equal(ticket.status, 200);
  const { flowId, ticketId } = JSON.parse(ticket.body);
  const redeem = (cookieHeader: string) => call('/_reader/activate', {
    host, method: 'POST', headers: {
      ...sameOrigin(targetOrigin), Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-Artifact-Activation': '1',
    }, body: JSON.stringify({ flowId, ticketId }),
  });
  assert.equal((await redeem('')).status, 403);
  const active = await redeem(nonceCookie);
  assert.equal(active.status, 204);
  assert.match(active.headers['set-cookie']![0], /__Host-artifacts_nonce_[0-9a-f]{16}=;.*Max-Age=0/);
  assert.match(active.headers['set-cookie']![1], /Secure; HttpOnly; Path=\/; SameSite=None; Partitioned; Max-Age=55/);
  const grant = cookie(active.headers, grantName);
  const raw = await call('/index.html', { host, headers: { Cookie: grant, 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(raw.status, 200);
  assert.equal(withoutLinkScript(raw.body, origin, headerAssets), expectedHtml);
  const csp = String(raw.headers['content-security-policy']);
  assert.match(csp, /^sandbox allow-scripts allow-same-origin;/);
  assert.ok(csp.endsWith(`frame-ancestors ${origin}`));
  assert.equal(raw.headers['permissions-policy'], 'publickey-credentials-get=(), publickey-credentials-create=()');
  assert.equal((await call('/index.html', { host, headers: { Cookie: grant, 'Sec-Fetch-Dest': 'document' } })).status, documentStatus);
  return { artifactId, releaseId, host, grant, post };
}

// Stream a large body slowly enough that a refusal answered before the
// body is read closes the socket mid-upload and hides the refusal.
// The promise rejects unless every chunk was written before the answer.
export async function streamPublish(port: number, headers: OutgoingHttpHeaders, chunks: Buffer[],
  { path = '/upload/publish?title=Large', agent = false }: { path?: string; agent?: Agent | false } = {}) {
  const req = request({
    hostname: '127.0.0.1', port, path, method: 'POST', agent,
    headers: { Host: rawBase, 'Content-Type': 'text/html', ...headers },
  });
  req.setTimeout(10_000, () => req.destroy(new Error('large publish timed out')));
  const response = new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    req.on('response', (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
  let written = false;
  const writer = (async () => {
    try {
      for (const chunk of chunks) {
        if (req.destroyed) return;
        if (!req.write(chunk)) await once(req, 'drain');
        await delay(30);
      }
      req.end();
      written = true;
    } catch {
      // Writing to a socket the server closed early: `written` stays false.
    }
  })();
  const result = await response;
  await writer;
  assert.ok(written, 'upload was cut before the whole body was sent');
  return { ...result, reusedSocket: req.reusedSocket };
}
