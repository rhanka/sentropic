import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, get } from 'node:https';
import type { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Page } from 'playwright-core';
import selfsigned from 'selfsigned';
import type {
  Account, ArtifactScope, ArtifactSession, Asset, ReaderActivation, Role,
} from '../../../core/src/ports/pages.ts';
import { bundleError, maxFileBytes } from '../../../core/src/ports/profile.ts';
import { createShell } from '../../../shell/svelte/host.ts';
import { body, cookie, cookies, jsonBody, opaque, redirect, sameOrigin, send } from './http.ts';

const siteName = 'preprod.pages.test';
const rawBase = 'preprod.artefacts.test';
const preauth = '__Host-pages_preauth';
const siteCookie = '__Host-pages_session';
const prehandoff = '__Host-pages_prehandoff';
const artifactCookie = '__Host-pages_artifact_session';
const nonceCookiePrefix = '__Host-artifacts_nonce_';
const nonceCookieFor = (nonce: string) =>
  nonceCookiePrefix + createHash('sha256').update(nonce).digest('hex').slice(0, 16);
const grantCookie = '__Host-artifacts_grant';
const workspace = 'workspace-publisher';
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');

const users = {
  publisher: { displayName: 'Publisher', email: 'publisher@example.test', approved: true },
  commenter: { displayName: 'Commenter', email: 'commenter@example.test', approved: true },
  viewer: { displayName: 'Viewer', email: 'viewer@example.test', approved: true },
} satisfies Record<string, Account>;
const roles = { publisher: 'admin', commenter: 'commenter', viewer: 'viewer' } satisfies Record<keyof typeof users, Role>;
type Actor = keyof typeof users;
type File = { asset: Asset; bytes: Buffer };
type Release = { id: string; workspaceId: string; files: Map<string, File> };
type BrowserSession = ArtifactSession & { parentId: string };
type Expiring = { expires: number };

const policy = 'publickey-credentials-get=(), publickey-credentials-create=()';
const safeHtmlCsp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'";

export async function startPagesFixture(t: TestContext) {
  const accounts = new Map<string, Actor>();
  const logins = new Map<string, Actor>();
  const handoffs = new Map<string, Expiring & { artifactId: string; parentId: string; digest: string; attempts: number }>();
  const sessions = new Map<string, BrowserSession>();
  const staged = new Map<string, Map<string, File>>();
  const uploads = new Map<string, { artifactId: string; parentId: string }>();
  const releases = new Map<string, Release>();
  const consent = new Set<string>();
  const tickets = new Map<string, Expiring & { nonce: string; flowId: string; session: BrowserSession; releaseId: string }>();
  const grants = new Map<string, Expiring & { session: BrowserSession; releaseId: string }>();
  let stagedWrites = 0;
  let publishCalls = 0;

  const stageScript = (await build({
    entryPoints: [fileURLToPath(new URL('./stage.ts', import.meta.url))], bundle: true, write: false,
  })).outputFiles[0].contents;
  const bridgeScript = await readFile(new URL('./bridge.js', import.meta.url));
  const cert = await selfsigned.generate([{ name: 'commonName', value: siteName }], { keySize: 2048 });
  t.signal.throwIfAborted();
  const server = createServer({ key: cert.private, cert: cert.cert });
  const sockets = new Set<Duplex>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
    // Connections still negotiating TLS are outside the HTTP connection pool.
    for (const socket of sockets) socket.destroy();
  }));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTPS fixture did not bind a port.');
  const { port } = address;
  const site = `https://${siteName}:${port}`;
  const pageOrigin = (id: string) => `https://${id}.${siteName}:${port}`;
  const shell = createShell(site, rawBase);

  function liveSession(session: BrowserSession | undefined, id: string): session is BrowserSession {
    const release = releases.get(id);
    return !!session && session.artifactId === id && session.workspaceId === release?.workspaceId &&
      accounts.has(session.parentId) && session.account.approved && session.canRead;
  }

  async function siteRoute(req: IncomingMessage, res: ServerResponse, url: URL, jar: Map<string, string>) {
    const parentId = jar.get(siteCookie) ?? '';
    const actor = accounts.get(parentId);
    const { pathname, searchParams } = url;
    if (req.method === 'GET' && pathname === '/auth/login') {
      const name = searchParams.get('actor');
      if (name !== 'publisher' && name !== 'commenter' && name !== 'viewer') return send(res, 401);
      const state = opaque();
      logins.set(state, name);
      return redirect(res, `/auth/callback?state=${state}`, [cookie(preauth, state, 60)]);
    }
    if (req.method === 'GET' && pathname === '/auth/callback') {
      const state = searchParams.get('state') ?? '';
      const login = logins.get(state);
      if (!login || state !== jar.get(preauth)) return send(res, 403);
      logins.delete(state);
      const id = opaque();
      accounts.set(id, login);
      return redirect(res, '/', [cookie(preauth, '', 0), cookie(siteCookie, id)]);
    }
    if (req.method === 'GET' && pathname === '/auth/me') return actor ? send(res, 200, users[actor]) : send(res, 401);
    if (req.method === 'GET' && pathname === '/_session/mint') {
      const id = searchParams.get('artifact') ?? '';
      const challenge = searchParams.get('d') ?? '';
      if (!actor || !users[actor].approved || !releases.has(id) || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return send(res, 403);
      const code = opaque();
      handoffs.set(digest(code), { artifactId: id, parentId, digest: challenge, expires: Date.now() + 60_000, attempts: 0 });
      return redirect(res, `${pageOrigin(id)}/_session/accept?code=${code}`);
    }
    if (req.method === 'GET' && pathname === '/api/workspaces_list') {
      if (!actor) return send(res, 401);
      return send(res, 200, actor === 'publisher' ? [{ ref: workspace, name: 'Personal workspace', canPublish: true }] : []);
    }
    if (pathname === '/upload/stage.js' && req.method === 'GET') {
      return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(stageScript);
    }
    if (pathname.startsWith('/upload/')) {
      const upload = uploads.get(pathname);
      if (actor !== 'publisher' || !upload || upload.parentId !== parentId) return send(res, 404);
      const files = staged.get(upload.artifactId)!;
      if (req.method === 'GET') {
        if (req.headers.accept === 'application/json') return send(res, 200, Array.from(files.values(), ({ asset }) => asset));
        return res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'",
        }).end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Upload files</title>
          <h1>Upload files</h1><form><label>Files <input type="file" multiple required></label>
          <button>Upload files</button><output></output></form><script src="/upload/stage.js" defer></script></html>`);
      }
      if (req.method !== 'PUT' || !sameOrigin(req, site)) return send(res, 403);
      const path = searchParams.get('path') ?? '';
      const bytes = await body(req, maxFileBytes);
      const asset = { path, mime: req.headers['content-type'] ?? '', size: bytes.length };
      const next = Array.from(files.values(), (file) => file.asset).filter((file) => file.path !== path);
      const error = bundleError([...next, asset], false);
      if (error) return send(res, 400, { error });
      files.set(path, { asset, bytes });
      stagedWrites++;
      return send(res, 204);
    }
    if (req.method !== 'POST' || ![
      '/api/artifacts_ensure', '/api/artifacts_create_upload_page', '/api/artifacts_list_assets', '/api/artifacts_publish_bundle_v2',
    ].includes(pathname)) return send(res, 404);
    if (actor !== 'publisher' || !sameOrigin(req, site)) return send(res, 403);
    const input = await jsonBody<ArtifactScope & { title?: string; assets?: Asset[] }>(req);
    if (!input.workspaceRef) return send(res, 400);
    if (input.workspaceRef !== workspace) return send(res, 403);
    if (pathname === '/api/artifacts_ensure') {
      if (!input.title?.trim()) return send(res, 400);
      const artifactId = randomUUID();
      staged.set(artifactId, new Map());
      return send(res, 200, { artifactId });
    }
    const files = staged.get(input.artifactId);
    if (!files) return send(res, 404);
    if (pathname === '/api/artifacts_create_upload_page') {
      const url = '/upload/' + opaque();
      uploads.set(url, { artifactId: input.artifactId, parentId });
      return send(res, 200, { url });
    }
    const assets = Array.from(files.values(), ({ asset }) => asset);
    if (pathname === '/api/artifacts_list_assets') return send(res, 200, assets);
    publishCalls++;
    if (bundleError(assets, true) || JSON.stringify(input.assets) !== JSON.stringify(assets)) return send(res, 400);
    releases.set(input.artifactId, { id: randomUUID(), workspaceId: workspace, files: new Map(files) });
    return send(res, 200, { url: pageOrigin(input.artifactId) + '/' });
  }

  async function artifactRoute(req: IncomingMessage, res: ServerResponse, url: URL, jar: Map<string, string>, id: string) {
    const release = releases.get(id);
    if (!release) return send(res, 404);
    const path = url.pathname;
    if (req.method === 'GET' && path === '/_session/start') {
      const challenge = opaque();
      return redirect(res, `${site}/_session/mint?artifact=${id}&d=${digest(challenge)}`, [cookie(prehandoff, challenge, 60)]);
    }
    if (req.method === 'GET' && path === '/_session/accept') {
      const codeHash = digest(url.searchParams.get('code') ?? '');
      const handoff = handoffs.get(codeHash);
      const actor = handoff && accounts.get(handoff.parentId);
      if (!actor || !handoff || handoff.expires < Date.now() || handoff.attempts >= 5) return send(res, 403);
      if (handoff.artifactId !== id || digest(jar.get(prehandoff) ?? '') !== handoff.digest) {
        handoff.attempts++;
        return send(res, 403);
      }
      handoffs.delete(codeHash);
      const childId = opaque();
      sessions.set(childId, {
        account: users[actor], parentId: handoff.parentId, artifactId: id, workspaceId: release.workspaceId,
        role: roles[actor], canRead: true,
      });
      return redirect(res, '/', [cookie(prehandoff, '', 0), cookie(artifactCookie, childId)]);
    }
    if (!['/_session/me', '/reader-gate', '/reader-consents/grant', '/reader-activation'].includes(path)) return send(res, 404);
    const session = sessions.get(jar.get(artifactCookie) ?? '');
    if (!liveSession(session, id)) return send(res, 401);
    const consentKey = session.account.email + '/' + session.workspaceId + '/' + id;
    const targetOrigin = shell.rawOrigin(id);
    if (req.method === 'GET') {
      if (path === '/_session/me') {
        const { parentId: _parentId, ...details } = session;
        return send(res, 200, details);
      }
      if (path === '/reader-gate') return send(res, 200, { consentRequired: !consent.has(consentKey), releaseId: release.id, targetOrigin });
      return send(res, 404);
    }
    if (req.method !== 'POST' || !sameOrigin(req, pageOrigin(id))) return send(res, 403);
    if (path === '/reader-consents/grant') {
      consent.add(consentKey);
      return send(res, 204);
    }
    if (path === '/reader-activation') {
      const input = await jsonBody<ReaderActivation>(req);
      if (!consent.has(consentKey) || input.artifactId !== id || input.releaseId !== release.id ||
          input.channel !== 'stable' || input.targetOrigin !== targetOrigin || !/^[A-Za-z0-9_-]{43}$/.test(input.nonce)) return send(res, 403);
      const flowId = opaque();
      const ticketId = opaque();
      tickets.set(ticketId, { nonce: input.nonce, flowId, session, releaseId: release.id, expires: Date.now() + 30_000 });
      return send(res, 200, { flowId, ticketId, targetOrigin });
    }
    return send(res, 404);
  }

  async function rawRoute(req: IncomingMessage, res: ServerResponse, url: URL, jar: Map<string, string>, id: string) {
    const release = releases.get(id);
    const path = url.pathname;
    if (!release || path.startsWith('/comments/') || path.startsWith('/upload/')) return send(res, 404);
    const headers = {
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': policy, 'X-Content-Type-Options': 'nosniff',
    };
    const ancestors = `frame-ancestors ${pageOrigin(id)}`;
    if (req.method === 'GET' && path === '/_reader/bridge') {
      return res.writeHead(200, {
        ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'self'; connect-src 'self'; ${ancestors}`,
      }).end(`<!doctype html><meta name="pages-parent-origin" content="${pageOrigin(id)}"><script type="module" src="/_reader/bridge.js"></script>`);
    }
    if (req.method === 'GET' && path === '/_reader/bridge.js') {
      return res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' }).end(bridgeScript);
    }
    if (req.method === 'GET' && path === '/_reader/nonce') {
      const nonce = opaque();
      res.setHeader('Set-Cookie', cookie(nonceCookieFor(nonce), nonce, 60, true));
      return send(res, 200, { nonce });
    }
    if (req.method === 'POST' && path === '/_reader/activate') {
      if (!sameOrigin(req, shell.rawOrigin(id)) || req.headers['x-artifact-activation'] !== '1') return send(res, 403);
      const input = await jsonBody<{ ticketId: string; flowId: string }>(req);
      const ticket = tickets.get(input.ticketId);
      if (Object.keys(input).length !== 2 || !ticket || ticket.expires < Date.now() || ticket.flowId !== input.flowId ||
          ticket.nonce !== jar.get(nonceCookieFor(ticket.nonce)) || ticket.releaseId !== release.id || !liveSession(ticket.session, id)) return send(res, 403);
      tickets.delete(input.ticketId);
      const grant = opaque();
      grants.set(grant, { session: ticket.session, releaseId: ticket.releaseId, expires: Date.now() + 55_000 });
      res.setHeader('Set-Cookie', [cookie(nonceCookieFor(ticket.nonce), '', 0, true), cookie(grantCookie, grant, 55, true)]);
      return send(res, 204);
    }
    if (req.method !== 'GET') return send(res, 404);
    const grant = grants.get(jar.get(grantCookie) ?? '');
    if (!grant || grant.expires < Date.now() || grant.releaseId !== release.id || !liveSession(grant.session, id)) return send(res, 401);
    const file = release.files.get(decodeURIComponent(path.slice(1)));
    if (!file) return send(res, 404);
    return res.writeHead(200, {
      ...headers,
      'Content-Type': file.asset.mime.startsWith('text/') ? file.asset.mime + '; charset=utf-8' : file.asset.mime,
      'Content-Security-Policy': `${safeHtmlCsp}; ${ancestors}`,
    }).end(file.bytes);
  }

  server.on('request', async (req, res) => {
    try {
      const host = req.headers.host;
      const url = new URL(req.url ?? '/', `https://${host}`);
      if (url.host !== host) return send(res, 404);
      const jar = cookies(req);
      if (!jar) return send(res, 400);
      if (await shell.handle(req, res)) return;
      if (url.origin === site) return await siteRoute(req, res, url, jar);
      const id = shell.artifactId(host);
      if (id) return await artifactRoute(req, res, url, jar, id);
      const rawId = url.hostname.split('.')[0];
      if (url.origin === shell.rawOrigin(rawId)) return await rawRoute(req, res, url, jar, rawId);
      return send(res, 404);
    } catch (error) {
      t.diagnostic(String(error));
      if (!res.headersSent) send(res, 400);
      else res.destroy();
    }
  });

  return {
    site, pageOrigin, rawOrigin: shell.rawOrigin, releases,
    get stagedWrites() { return stagedWrites; },
    get publishCalls() { return publishCalls; },
    async signIn(page: Page, actor: Actor, { mobile = false } = {}) {
      await page.goto(`${site}/auth/login?actor=${actor}`);
      const accountName = 'Compte de ' + users[actor].displayName;
      if (!mobile) {
        await page.getByRole('button', { name: accountName }).waitFor();
        return;
      }
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      const menu = page.getByRole('dialog', { name: 'Menu du site', exact: true });
      await menu.getByRole('button', { name: 'Se déconnecter', exact: true }).waitFor();
      const description = await menu.evaluate(dialog =>
        document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent);
      assert.equal(description, users[actor].displayName);
      await menu.getByRole('button', { name: 'Fermer', exact: true }).click();
    },
    status(origin: string, path: string) {
      return new Promise<number | undefined>((resolve, reject) => {
        get(`https://127.0.0.1:${port}${path}`, {
          headers: { Host: new URL(origin).host }, rejectUnauthorized: false, agent: false, signal: t.signal,
        }, (response) => {
          response.resume();
          resolve(response.statusCode);
        }).on('error', reject);
      });
    },
  };
}
