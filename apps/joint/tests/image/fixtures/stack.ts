// Counterparties of the joint image: login service, object storage and a browser
// client. They reuse the fixtures of the Pages suites, mounted next to the code
// of the image, so the paths below are those of the image.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { TestContext } from 'node:test';

export const fromPages = createRequire('/srv/pages/server/app.ts');
export const ports = { issuer: 18_081, storage: 18_082, pages: 8081, health: 9091 };

const { startFakeIdp } = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/oidc.ts'));
const http = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/server-http.ts'));
const { userKeyFor } = await import(fromPages.resolve('/srv/pages/server/adapters/s3.ts'));
const { ATTRIBUTION, BODY_CODEC } = await import(fromPages.resolve('/srv/pages/server/comments/validate-d12.ts'));

export const call = http.client(ports.pages);

/** What the program says of each function: its state, how often it started again, and why. */
export async function functions() {
  const response = await fetch(`http://127.0.0.1:${ports.health}/functions`, { signal: AbortSignal.timeout(5_000) });
  const { functions } = await response.json() as { functions: Record<string, { state: string; restarts: number; lastRestart?: string }> };
  return Object.fromEntries(Object.entries(functions).sort().map(([name, { state, restarts, lastRestart }]) =>
    [name, [state, restarts, lastRestart].filter((word) => word !== undefined).join(' ')]));
}

async function startStorage(t: TestContext) {
  const objects = new Map<string, Buffer>();
  const server = createServer(async (req, res) => {
    const key = new URL(req.url!, 'http://storage').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      res.end();
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
    } else if (req.method === 'GET' && objects.has(key)) {
      res.end(objects.get(key));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
    }
  }).listen(ports.storage, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
}

/** Starts the login service and the storage, then signs one user in through the image. */
export async function startStack(t: TestContext) {
  const issuer = await startFakeIdp(t, http.site, ports.issuer);
  await startStorage(t);
  const session: string = await http.signIn(call, (url: URL) =>
    issuer.authorize(url, { claims: { sub: 'owner', name: 'Page Owner', email: 'owner@example.test' } }));
  return { session, principal: userKeyFor(issuer.issuer, 'owner') as string };
}

export type Session = Awaited<ReturnType<typeof startStack>>;

/** Publishes a new page and reads it back on its own origin. */
export async function publish(session: Session, text: string) {
  const html = `<!doctype html><title>Joint image</title><p>${text}</p>`;
  // With comments on, the reader adds its agent to every HTML file.
  const served = html.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script>');
  const page = await http.publishAndRead(call, session.session, html, served);
  return page as { artifactId: string; releaseId: string };
}

/**
 * Pins a comment on a page, then reads the thread back. Two comments written at the
 * same moment conflict in PostgreSQL (40001), and Pages answers 503 to one of them
 * without a second try. `onConflict` accepts that answer: the same command is sent again,
 * with its idempotency key, at most four times. Without it, a 503 fails. The traffic suite
 * then compares the number of these answers with the conflicts in the database log.
 * Returns the check of the thread: exactly this comment, neither lost nor doubled.
 */
export async function comment({ session, principal }: Session, page: { artifactId: string; releaseId: string }, text: string,
  onConflict?: () => void | Promise<void>) {
  const mount = `/api/comments/${page.artifactId}`;
  const headers = { ...http.sameOrigin(http.site), Cookie: session, 'Content-Type': 'application/json' };
  const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${principal}` };
  const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: page.artifactId };
  const source = { variant: 'observed', sourceVersion: page.releaseId, evidence: 'reader-consent' };
  const provenance = { attribution: ATTRIBUTION };
  const create = async (path: string, id: string, content: object) => {
    const send = () => call(mount + path, { method: 'POST', headers, body: JSON.stringify({
      scope, content, decisionRef: '', idempotencyKey: id, expected: { kind: 'creation', aggregateVersion: 0 } }) });
    let response = await send();
    for (let again = 0; onConflict && again < 4 && response.status === 503; again += 1) {
      await onConflict();
      response = await send();
    }
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).hash as string;
  };
  const [annotationId, threadId, commentId] = [randomUUID(), randomUUID(), randomUUID()];
  const annotationHash = await create('/annotations', annotationId, {
    annotationId, primary: { resource, source }, secondary: [], body: { text: 'pin', codec: BODY_CODEC }, provenance,
    visualAnchors: [{ anchor: { kind: 'ui', resource, source, surfaceKey: 's1', renderVersion: page.releaseId },
      frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick' }],
  });
  const threadHash = await create('/threads', threadId,
    { threadId, trigger: 'initial-registration', annotationId, primary: { resource, source }, provenance });
  await create('/', commentId, { threadId, commentId, parentCommentId: null, provenance,
    structureRevision: { id: threadId, hash: threadHash }, annotationPin: { annotationId, revisionHash: annotationHash },
    body: { text, codec: BODY_CODEC } });
  const check = async () => {
    const listed = await call(`${mount}/threads/${threadId}/comments`, { headers });
    assert.equal(listed.status, 200, listed.body);
    assert.deepEqual(JSON.parse(listed.body).records.map((record: { body: { text: string } }) => record.body.text), [text]);
  };
  await check();
  return check;
}
