import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHmacGrantSigner } from '@sentropic/artifacts/content/grants';
import { createSqliteActivationStore, createSqliteWriter, openSqliteDatabase } from '@sentropic/artifacts/sqlite';
import { createContentHost } from '../src/host';
const baseDomain = 'artifacts.example.test';
const artifactId = '11111111-1111-4111-8111-111111111111';
const releaseId = '22222222-2222-4222-8222-222222222222';
const targetOrigin = `https://${artifactId}.${baseDomain}`;
const html = Buffer.from('<!doctype html><h1>Private page</h1>');
const htmlDigest = createHash('sha256').update(html).digest('hex');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** One browser cookie jar, shared by every opening made with it. */
function createBrowserJar() {
  const cookies = new Map<string, string>();
  return {
    apply(response: Response) {
      const setCookies = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? ''];
      for (const raw of setCookies) {
        const [pair, ...attrs] = raw.split(';').map((part) => part.trim());
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        if (value === '' || attrs.some((attr) => /^max-age=0$/i.test(attr))) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    header: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    has: (name: string) => cookies.has(name),
  };
}
function setupWorld() {
  const db = openSqliteDatabase(':memory:');
  const store = createSqliteActivationStore({ db, writer: createSqliteWriter(db), namespace: 'scope-1' });
  let canRead = true;
  const host = createContentHost({
    baseDomain, enabled: () => true,
    grants: createHmacGrantSigner({ secret: '0123456789abcdef0123456789abcdef' }),
    current: async () => canRead, isApprovedAccount: async () => canRead,
    acls: { async getArtifactAcl(id) {
      return id === artifactId ? { ownerId: 'reader-1', storageScopeId: 'scope-1', isPublic: false, withdrawn: false, grants: [] } : undefined;
    } },
    lifecycle: { async stateOf() { return 'active'; }, canRead: () => canRead },
    publication: {
      async getCurrent(id) {
        return id === artifactId ? { releaseId, manifest: JSON.stringify({ files: [{ path: 'index.html', digest: `sha256:${htmlDigest}`, size: html.length, mimeType: 'text/html' }] }) } : undefined;
      },
      async getRelease() { return undefined; },
    },
    blobs: { async getBlob() { return html; } },
    // The nonce presented in a cookie must digest to the flow's stored nonce digest.
    async activate(input) {
      const flow = await store.flows.peek(input.flowId);
      if (!flow || flow.artifactId !== artifactId || flow.targetOrigin !== input.targetOrigin) return undefined;
      const candidates = Array.isArray(input.nonce) ? input.nonce : [input.nonce];
      const matched = candidates.find((c) => /^[A-Za-z0-9_-]{43,128}$/.test(c) && digest(c) === flow.nonceDigest);
      if (!matched) return undefined;
      const ticket = await store.consume({ flowId: input.flowId, ticketId: input.ticketId,
        expected: { ...flow, nonceDigest: digest(matched) } }, async () => canRead);
      if (!ticket) return undefined;
      return { ticket, nonce: matched };
    },
  });
  async function issueFlow(nonce: string) {
    const ticket = await store.tickets.issue!({ subjectId: 'reader-1', artifactId, releaseId, channel: 'stable', ticketId: randomUUID() }, 60_000);
    const flow = {
      subjectId: 'reader-1', artifactId, releaseId, channel: 'stable' as const, nonceDigest: digest(nonce),
      sessionId: 'session-1', profileDigest: 'ab'.repeat(32), policyRevision: 'rev-1', targetOrigin,
      flowId: randomUUID(), ticketId: ticket.ticketId, expiresAt: ticket.expiresAt - 30_000,
    };
    await store.flows.put(flow);
    return { flowId: flow.flowId, ticketId: flow.ticketId };
  }
  async function requestNonce(jar: ReturnType<typeof createBrowserJar>) {
    const response = await host.fetch(new Request(`${targetOrigin}/_reader/nonce`));
    expect(response.status).toBe(200);
    jar.apply(response);
    const pair = response.headers.getSetCookie()[0]!.split(';', 1)[0]!;
    return { nonce: (await response.json() as { nonce: string }).nonce,
      name: pair.slice(0, pair.indexOf('=')), cookieHeader: jar.header() };
  }
  const activate = (cookieHeader: string, flow: { flowId: string; ticketId: string }) => host.fetch(new Request(`${targetOrigin}/_reader/activate`, {
    method: 'POST',
    headers: { origin: targetOrigin, 'content-type': 'application/json', 'x-artifact-activation': '1', cookie: cookieHeader },
    body: JSON.stringify(flow),
  }));
  return { db, host, issueFlow, requestNonce, activate, setCanRead: (allowed: boolean) => { canRead = allowed; } };
}
describe('two openings of one private page from one browser', () => {
  let world: ReturnType<typeof setupWorld>;
  afterEach(() => world.db.close());
  it('both nonces requested before either redemption: both redeem 204 and both read the page', async () => {
    world = setupWorld();
    const jar = createBrowserJar();
    const first = await world.requestNonce(jar);
    const second = await world.requestNonce(jar);
    const firstFlow = await world.issueFlow(first.nonce);
    const secondFlow = await world.issueFlow(second.nonce);
    const firstRes = await world.activate(jar.header(), firstFlow);
    jar.apply(firstRes);
    expect(firstRes.status).toBe(204);
    // The first redemption clears exactly the first opening's nonce cookie; the second opening keeps its own.
    expect(jar.has(first.name)).toBe(false);
    expect(jar.has(second.name)).toBe(true);
    const secondRes = await world.activate(jar.header(), secondFlow);
    jar.apply(secondRes);
    expect(secondRes.status).toBe(204);
    expect(jar.has(second.name)).toBe(false);
    const pages = await Promise.all([
      world.host.fetch(new Request(`${targetOrigin}/index.html`, { headers: { cookie: jar.header() } })),
      world.host.fetch(new Request(`${targetOrigin}/index.html`, { headers: { cookie: jar.header() } })),
    ]);
    expect(pages.map((page) => page.status)).toEqual([200, 200]);
    const reused = await world.activate(first.cookieHeader, firstFlow);
    expect(reused.status).toBe(403);
    expect(reused.headers.get('set-cookie')).toBeNull();
  });
  it('sixty openings one after another in the same jar all succeed', async () => {
    world = setupWorld();
    const jar = createBrowserJar();
    for (let opening = 1; opening <= 60; opening++) {
      const { nonce } = await world.requestNonce(jar);
      const flow = await world.issueFlow(nonce);
      const response = await world.activate(jar.header(), flow);
      jar.apply(response);
      expect(response.status, `opening ${opening}`).toBe(204);
    }
    // Every redemption cleared its own nonce cookie, so only the grant cookie remains in the jar.
    expect(jar.header()).not.toContain('__Host-artifacts_nonce_');
    const page = await world.host.fetch(new Request(`${targetOrigin}/index.html`, { headers: { cookie: jar.header() } }));
    expect(page.status).toBe(200);
  });
  it('a revoked read right, a different jar, and a duplicated cookie each refuse activation with no grant cookie', async () => {
    world = setupWorld();
    const jar = createBrowserJar();
    const first = await world.requestNonce(jar);
    const firstFlow = await world.issueFlow(first.nonce);
    world.setCanRead(false);
    const revoked = await world.activate(jar.header(), firstFlow);
    expect(revoked.status).toBe(403);
    expect(revoked.headers.get('set-cookie')).toBeNull();
    world.setCanRead(true);
    const second = await world.requestNonce(jar);
    const secondFlow = await world.issueFlow(second.nonce);
    const otherJar = createBrowserJar();
    await world.requestNonce(otherJar);
    const differentJar = await world.activate(otherJar.header(), secondFlow);
    expect(differentJar.status).toBe(403);
    expect(differentJar.headers.get('set-cookie')).toBeNull();
    const duplicated = await world.activate(`${jar.header()}; ${jar.header()}`, secondFlow);
    expect(duplicated.status).toBe(403);
    expect(duplicated.headers.get('set-cookie')).toBeNull();
  });
});
