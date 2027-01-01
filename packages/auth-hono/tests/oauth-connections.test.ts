import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { connectionBodyLimit, connectionHandler, type OAuthConnectionsStore } from '../src/oauth/connections-handler.js';
import type { CreateOAuthRouterOptions } from '../src/oauth/router.js';

const origin = 'https://idp.example';
const user = { id: 'user-1' };
const session = { id: 'session-1', userId: user.id, expiresAt: new Date(Date.now() + 60_000) };
const ports = {
  clock: { now: () => new Date() },
  cookies: { readSessionToken: (request: Request) => request.headers.get('cookie') },
  tokens: {
    verifySessionToken: async () => ({ sessionId: session.id, userId: user.id }),
    hashSecret: async (value: string) => value,
  },
  sessions: { findByTokenHash: async () => session, touch: async () => undefined },
  users: { findById: async () => user },
  accountPolicy: { canAuthenticate: async () => ({ allowed: true }) },
};
const connection = {
  client: 'client-1', resource: 'https://pages.example/mcp', name: 'Assistant',
  returnUris: ['https://assistant.example/callback'], scopes: ['pages:read'], agreedAt: '2027-01-01T00:00:00.000Z',
};
const key = { client: connection.client, resource: connection.resource };

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

// Listens on a socket and hands every POST a body stream, as the production Node server does.
const listen = async () => {
  const store = { list: vi.fn(async () => [connection]), cut: vi.fn(async () => undefined) } satisfies OAuthConnectionsStore;
  const options = { ports, consentUrl: `${origin}/auth/oauth/consent` } as unknown as CreateOAuthRouterOptions;
  const app = new Hono()
    .post('/connections', connectionBodyLimit, connectionHandler(options, store, false))
    .post('/connections/cut', connectionBodyLimit, connectionHandler(options, store, true));
  const server = createServer(async (incoming, outgoing) => {
    const response = await app.fetch(new Request(`http://idp.internal${incoming.url}`, {
      method: 'POST', headers: incoming.headers as Record<string, string>,
      body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half',
    } as RequestInit));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body?: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', body, headers: { origin, cookie: 'token', ...headers } });
  return { post, store };
};

const refused = async (response: Response, reason: string) => {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'invalid_request', error_description: reason });
};

describe('OAuth connections over a Node server', () => {
  it('lists the connections of the signed-in user for a POST without a body', async () => {
    const { post, store } = await listen();
    const response = await post('/connections');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connections: [{ client: 'client-1', name: 'Assistant' }] });
    expect(store.list).toHaveBeenCalledWith(user.id);
  });

  it('refuses a list request that carries a body or a query', async () => {
    const { post, store } = await listen();
    const byteOrderMark = new Uint8Array([0xef, 0xbb, 0xbf]);
    for (const body of ['{}', ' ', byteOrderMark]) {
      await refused(await post('/connections', body), 'Listing connections takes no request body.');
    }
    await refused(await post('/connections?all=1'), 'A connection request takes no query string.');
    expect(store.list).not.toHaveBeenCalled();
  });

  it('cuts one connection and refuses a malformed key', async () => {
    const { post, store } = await listen();
    expect((await post('/connections/cut', JSON.stringify(key))).status).toBe(204);
    expect(store.cut).toHaveBeenCalledWith(user.id, key);
    const rule = 'Cutting a connection takes exactly "client" (text) and "resource" (text or null).';
    await refused(await post('/connections/cut'), rule);
    await refused(await post('/connections/cut', JSON.stringify({ ...key, all: true })), rule);
    await refused(await post('/connections/cut', JSON.stringify({ ...key, resource: 1 })), rule);
    expect(store.cut).toHaveBeenCalledTimes(1);
  });

  it('refuses a request above 4096 bytes on both routes', async () => {
    const { post, store } = await listen();
    for (const path of ['/connections', '/connections/cut']) {
      const response = await post(path, JSON.stringify({ ...key, client: 'x'.repeat(5000) }));
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error_description: 'A connection request holds at most 4096 bytes.' });
    }
    expect(store.list).not.toHaveBeenCalled();
    expect(store.cut).not.toHaveBeenCalled();
  });

  it('refuses another site and a visitor without a session', async () => {
    const { post } = await listen();
    expect((await post('/connections', undefined, { origin: 'https://other.example' })).status).toBe(403);
    expect((await post('/connections', undefined, { cookie: '' })).status).toBe(401);
  });
});
