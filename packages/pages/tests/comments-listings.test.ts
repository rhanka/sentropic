import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { userKeyFor } from '../server/adapters/s3.ts';
import { openPagesComments } from '../server/comments/comments.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { assembleThreads, fetchThreads, type CommentsHead } from '../server/comments/assemble.ts';
import { ATTRIBUTION, BODY_CODEC } from '../server/comments/validate-d12.ts';
import { createPagesServer } from '../server/app.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, publishAndRead, rawBase, readPublishedPage, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { openPagesArtifacts } from '../server/v1/artifacts.ts';
import { createPagesReader } from '../server/v1/reader.ts';
import { createArtifactCommentsAuthority } from '../server/v1/comments-authority.ts';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';

const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${'a'.repeat(64)}` };
// PostgreSQL ended the session (57P01 to 57P03) or the socket closed under the client.
const connectionClosed = (error: unknown) => {
  const { code = '', message = '' } = (error ?? {}) as { code?: string; message?: string };
  return /^57P0[1-3]$|^ECONNRESET$|^EPIPE$/.test(code) || message.startsWith('Connection terminated');
};
const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const page = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
const pageResource = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
const head = (kind: string, extra: Record<string, unknown>) => ({ kind, scope, hash: `${kind}:${(extra as { id?: string }).id ?? ''}`, ...extra });

test('W-M2-8 assembly hides non-D1 threads whole and never throws', () => {
  const anchor = (surfaceKey: string, resource = pageResource, kind = 'ui') => ({
    anchor: { kind, resource, source: { variant: 'observed', sourceVersion: id(9), evidence: 'reader-consent' }, surfaceKey, renderVersion: id(9) },
    frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick',
  });
  const clean = (n: number) => head('annotation-revision', { annotationId: id(n), secondary: [], visualAnchors: [anchor(`s${n}`)] });
  const thread = (n: number, annotationId: string | null) => head('thread-structure-revision', { threadId: id(n), annotationId });
  const comment = (n: number, threadId: string, extra: Record<string, unknown> = {}) => head('comment-revision', {
    threadId, commentId: id(n), body: { text: `c${n}`, codec: {}, ...extra },
  });
  const records = [
    clean(3), thread(3, id(3)), comment(4, id(3)),
    head('annotation-revision', { annotationId: id(5), secondary: [], visualAnchors: [anchor('s5'), anchor('s5b')] }), thread(5, id(5)), comment(9, id(5)),
    head('annotation-revision', { annotationId: id(6), secondary: [], visualAnchors: [anchor('s6', { ...pageResource, id: id(2) })] }), thread(6, id(6)),
    head('annotation-revision', { annotationId: id(10), secondary: [{ resource: pageResource }], visualAnchors: [anchor('s10')] }), thread(10, id(10)), comment(11, id(10)),
    head('annotation-revision', { annotationId: id(12), secondary: [], visualAnchors: [anchor('s12', pageResource, 'text')] }), thread(12, id(12)), comment(13, id(12)),
    { kind: 'annotation-revision', annotationId: id(14) }, thread(14, id(14)), comment(15, id(14)),
    head('annotation-revision', { annotationId: id(16), secondary: [], visualAnchors: [{}] }), thread(16, id(16)), comment(17, id(16)),
    clean(7), thread(7, id(7)), comment(8, id(7), { segments: [{ start: 0, end: 1, digest: 'x' }] }),
  ] as unknown as CommentsHead[];
  const threads = assembleThreads(records, { scope, pageId: page.id, releaseId: id(9) });
  assert.deepEqual(threads.map((t) => t.threadId), [id(3), id(7)]);
  assert.deepEqual(threads[0].rows.map((r) => r.text), ['c4']);
  assert.equal(threads[0].rows[0].sectionKey, 's3');
  assert.deepEqual(threads[1].rows.map((r) => r.text), ['c8']);
  assert.equal(threads.every((t) => t.rows.every((r) => r.sectionKey === t.sectionKey)), true);
});

test('W-M2-8 fetch half pages both listings and hides before LST2', async () => {
  const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
  const ui = (surfaceKey: string, res = resource, kind = 'ui') => ({
    anchor: { kind, resource: res, source: { variant: 'observed', sourceVersion: id(9), evidence: 'reader-consent' }, surfaceKey, renderVersion: id(9) },
    frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick',
  });
  const full = (surfaceKey: string) => head('annotation-revision', { annotationId: id(3), secondary: [], visualAnchors: [ui(surfaceKey)] }) as unknown as CommentsHead;
  const hidden = head('annotation-revision', { annotationId: id(5), secondary: [], visualAnchors: [ui('s5'), ui('s5b')] }) as unknown as CommentsHead;
  const cleanThread = head('thread-structure-revision', { threadId: id(3), annotationId: id(3) }) as unknown as CommentsHead;
  const hiddenThread = head('thread-structure-revision', { threadId: id(5), annotationId: id(5) }) as unknown as CommentsHead;
  const comment = (n: number, threadId: string) => head('comment-revision', { threadId, commentId: id(n), body: { text: `c${n}`, codec: {} } }) as unknown as CommentsHead;
  // LST1 is split across two pages to prove paging to exhaustion.
  const l1 = [[full('s3')] as CommentsHead[], [hidden, hiddenThread, cleanThread] as CommentsHead[]];
  const reads: string[] = [];
  const read = async (list: { kind: string; threadId?: string }, cursor: string | null) => {
    reads.push(`${list.kind}:${list.threadId ?? ''}:${cursor ?? ''}`);
    return list.kind === 'by-resource'
      ? { records: l1[cursor === null ? 0 : 1], nextCursor: cursor === null ? 'p2' : null }
      : { records: list.threadId === id(3) ? [comment(4, id(3))] : [], nextCursor: null };
  };
  const threads = await fetchThreads(read, { scope, pageId: resource.id, releaseId: id(9) });
  assert.deepEqual(threads.map((t) => t.threadId), [id(3)]);
  assert.deepEqual(threads[0].rows.map((r) => r.text), ['c4']);
  assert.equal(reads.filter((r) => r.startsWith('by-resource')).length, 2);
  // The hidden thread is refused before its LST2 read: only the visible one is fetched.
  assert.deepEqual(reads.filter((r) => r.startsWith('by-thread')), [`by-thread:${id(3)}:`]);
  // LST2 fan-out is bounded to batches of at most 8 concurrent reads (F4).
  const manyAnnotations = Array.from({ length: 12 }, (_, i) => head('annotation-revision', {
    annotationId: id(20 + i), secondary: [], visualAnchors: [ui(`s${20 + i}`)],
  }) as unknown as CommentsHead);
  const manyThreads = Array.from({ length: 12 }, (_, i) => head('thread-structure-revision', {
    threadId: id(20 + i), annotationId: id(20 + i),
  }) as unknown as CommentsHead);
  let inFlight = 0, maxInFlight = 0;
  const boundedRead = async (list: { kind: string; threadId?: string }) => {
    if (list.kind === 'by-resource') return { records: [...manyAnnotations, ...manyThreads], nextCursor: null };
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return { records: [comment(50, list.threadId!)], nextCursor: null };
  };
  const many = await fetchThreads(boundedRead, { scope, pageId: resource.id, releaseId: id(9) });
  assert.equal(many.length, 12);
  assert.equal(maxInFlight, 8);
});

test('mount query gate rejects listing keys on admitted non-listing GETs with 400', async (t) => {
  const ports = { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const },
    decisions: { resolve: async () => null } };
  const comments = openPagesComments<string>(
    { PAGES_COMMENTS: 'on', DATABASE_URL: 'postgres://127.0.0.1:1/unavailable', COMMENTS_CURSOR_KEY: '03'.repeat(32) },
    ports,
    { authority: {
      open: async (_actor, pageId) => ({
        scope, pageId, releaseId: id(9), principal: 'a'.repeat(64), consented: true, canComment: true,
        resource: pageResource, withContext: (run) => run(),
      }),
      labels: async () => ({}),
    } },
  );
  t.after(async () => { await comments.opened?.catch(() => undefined); await comments.close(); });
  const mount = `/api/comments/${page.id}`;
  const lst1 = `?namespace=artifacts&kind=artifact&id=${page.id}`;
  const callMount = (method: string, target: string) => comments.route({
    req: { method, headers: {} } as IncomingMessage, origin: site, target, path: target.split('?', 1)[0],
  }, 'owner');
  for (const [method, target] of [
    ['GET', `${mount}/annotations/${id(3)}${lst1}`],
    ['GET', `${mount}/annotations/${id(3)}?limit=1&cursor=c`],
    ['GET', `${mount}/threads/${id(3)}${lst1}`],
    ['GET', `${mount}/threads/${id(3)}?limit=1`],
    ['GET', `${mount}/${id(3)}${lst1}`],
    ['GET', `${mount}/annotations/${id(3)}/revisions${lst1}`],
    ['GET', `${mount}/threads/${id(3)}/revisions${lst1}&limit=1`],
    ['POST', `${mount}/annotations${lst1}`],
  ] as const) {
    const res = await callMount(method, target);
    assert.equal(res.status, 400, `${method} ${target}`);
    assert.deepEqual(await res.json(), { code: 'invalid-request' }, `${method} ${target}`);
  }
  assert.equal((await callMount('GET', `${mount}/threads/by-resource${lst1}`)).status, 503);
});

type Post = (path: string, body: object) => Promise<{ status: number; body: string }>;
type Target = { scope: { tenantId: string; workspaceId: string }; namespace: string; kind: string; id: string };
// Creates annotation (renderVersion = release), thread and one comment through the real mount.
async function seedThread(post: Post, target: Target, threadId: string, commentId: string, release: string, commentText: string, annotationId: string = target.id) {
  const provenance = { attribution: ATTRIBUTION };
  const source = { variant: 'observed', sourceVersion: release, evidence: 'reader-consent' };
  const page = `/api/comments/${target.id}`;
  const annotation = await post(`${page}/annotations`, { scope: target.scope, idempotencyKey: annotationId, decisionRef: '',
    expected: { kind: 'creation', aggregateVersion: 0 }, content: { annotationId, primary: { resource: target, source },
      secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: target, source, surfaceKey: 's1', renderVersion: release },
        frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick' }],
      body: { text: 'pin', codec: BODY_CODEC }, provenance } });
  assert.equal(annotation.status, 200, annotation.body);
  const annHash = (JSON.parse(annotation.body) as { hash: string }).hash;
  const thread = await post(`${page}/threads`, { scope: target.scope, idempotencyKey: threadId, decisionRef: '',
    expected: { kind: 'creation', aggregateVersion: 0 }, content: { threadId, trigger: 'initial-registration',
      primary: { resource: target, source }, annotationId, provenance } });
  assert.equal(thread.status, 200, thread.body);
  const threadHash = (JSON.parse(thread.body) as { hash: string }).hash;
  const comment = await post(`${page}/`, { scope: target.scope, idempotencyKey: commentId, decisionRef: '',
    expected: { kind: 'creation', aggregateVersion: 0 }, content: { threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: threadHash }, annotationPin: { annotationId, revisionHash: annHash },
      body: { text: commentText, codec: BODY_CODEC }, provenance } });
  assert.equal(comment.status, 200, comment.body);
  return { threadHash, annHash, commentHash: (JSON.parse(comment.body) as { hash: string }).hash };
}

test('W-LST-1 listings through the mount confine to the URL page', { skip: !process.env.DATABASE_URL }, async (t) => {
  const url = process.env.DATABASE_URL!;
  const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof import('pg');
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
  try { await admin.query('DROP DATABASE IF EXISTS pages_cp3a'); await admin.query('CREATE DATABASE pages_cp3a'); }
  finally { await admin.end(); }
  const databaseUrl = new URL('/pages_cp3a', url).href;
  const db = new Pool({ connectionString: databaseUrl, max: 2 });
  let importEnv: Awaited<ReturnType<typeof importEmptyPreprod>>;
  try {
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
      ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
    await db.query(entries[0].sql);
    await db.query(buildInstallScript('pages_app', entries));
    importEnv = await importEmptyPreprod(db);
  } finally { await db.end(); }
  const { driver, close } = createCommentsPgDriver(databaseUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const server = createPagesServer({ env: { PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test',
    PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl,
    COMMENTS_CURSOR_KEY: '03'.repeat(32), ...importEnv } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const owner = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'owner', name: 'Page Owner', email: 'owner@example.test' } }));
  const commentedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>');
  const { artifactId, releaseId, post } = await publishAndRead(call, owner, testHtml, commentedHtml);
  const siblingPage = await publishAndRead(call, owner, testHtml, commentedHtml);
  const mount = `/api/comments/${artifactId}`;
  const principal = userKeyFor(idp.issuer, 'owner');
  const pageScope = { tenantId: 'pages-preprod', workspaceId: `personal:${principal}` };
  const resourceOf = (artifact: string) => ({ scope: pageScope, namespace: 'artifacts', kind: 'artifact', id: artifact });
  const resource = resourceOf(artifactId);
  const siblingResource = resourceOf(siblingPage.artifactId);
  const headers = { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' };
  const seed = (target: typeof resource, threadId: string, commentId: string, release: string, commentText: string) =>
    seedThread(post, target, threadId, commentId, release, commentText);
  const threadId = id(3), siblingThreadId = id(4);
  await seed(resource, threadId, id(5), releaseId, 'own-comment');
  await seed(siblingResource, siblingThreadId, id(6), siblingPage.releaseId, 'sibling-secret-body');
  const query = (target: typeof resource) => `?namespace=${target.namespace}&kind=${target.kind}&id=${target.id}`;
  const own = await call(`${mount}/threads/by-resource${query(resource)}`, { headers });
  assert.equal(own.status, 200, own.body);
  const listed = JSON.parse(own.body) as { records: Array<{ kind: string }>; nextCursor: string | null };
  assert.deepEqual(listed.records.map((r) => r.kind).sort(), ['annotation-revision', 'thread-structure-revision']);
  // Verify limit & cursor pagination are forwarded unchanged through the mount.
  const firstPage = await call(`${mount}/threads/by-resource${query(resource)}&limit=1`, { headers });
  assert.equal(firstPage.status, 200, firstPage.body);
  const p1 = JSON.parse(firstPage.body) as { records: Array<{ kind: string }>; nextCursor: string | null };
  assert.equal(p1.records.length, 1);
  assert.ok(p1.nextCursor);
  const secondPage = await call(`${mount}/threads/by-resource${query(resource)}&limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`, { headers });
  assert.equal(secondPage.status, 200, secondPage.body);
  const p2 = JSON.parse(secondPage.body) as { records: Array<{ kind: string }>; nextCursor: string | null };
  assert.deepEqual([...p1.records, ...p2.records].map((r) => r.kind).sort(), ['annotation-revision', 'thread-structure-revision']);
  assert.equal(p2.nextCursor, null);
  const ownComments = await call(`${mount}/threads/${threadId}/comments`, { headers });
  assert.equal(ownComments.status, 200, ownComments.body);
  const ownListing = JSON.parse(ownComments.body) as { records: Array<{ body: { text: string } }>; states?: unknown[] };
  assert.deepEqual(ownListing.records.map((r) => r.body.text), ['own-comment']);
  assert.ok(Array.isArray(ownListing.states) && ownListing.states.length === ownListing.records.length);
  const refused = await call(`${mount}/threads/${threadId}/comments?limit=1&cursor=comments-chain-v1:${'0'.repeat(64)}`, { headers });
  assert.ok(refused.status === 400 && (JSON.parse(refused.body) as { code: string }).code === 'invalid-request', refused.body);
  const siblingComments = await call(`${mount}/threads/${siblingThreadId}/comments`, { headers });
  assert.equal(siblingComments.status, 403, siblingComments.body);
  assert.ok(!siblingComments.body.includes('sibling-secret-body'));
  assert.equal((await call(`${mount}/threads/by-resource${query(siblingResource)}`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/by-resource${query(resource)}&id=${siblingPage.artifactId}`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/by-resource${query(resource)}&extra=1`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${id(99)}/comments`, { headers })).status, 404);
  assert.equal((await call(`${mount}/threads/not-a-uuid/comments`, { headers })).status, 404);
  assert.equal((await call(`${mount}/threads/${threadId}/comments?extra=1`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${threadId}/comments?limit=1&limit=2`, { headers })).status, 400);
  assert.equal((await call(`${mount}/annotations/${artifactId}${query(resource)}`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${threadId}?limit=1&cursor=c`, { headers })).status, 400);
  assert.equal((await call(`${mount}/threads/${threadId}/revisions${query(resource)}`, { headers })).status, 400);
});

// cluster-mesh 0.30 shapes: chronological listing, aligned states, refused pre-0.30 cursors.
const w030 = () => {
  const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: id(1) };
  const anchor = (surfaceKey: string) => ({
    anchor: { kind: 'ui', resource, source: { variant: 'observed', sourceVersion: id(9), evidence: 'reader-consent' }, surfaceKey, renderVersion: id(9) },
    frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick',
  });
  return {
    resource,
    annotation: head('annotation-revision', { annotationId: id(3), secondary: [], visualAnchors: [anchor('s3')] }) as unknown as CommentsHead,
    thread: head('thread-structure-revision', { threadId: id(3), annotationId: id(3) }) as unknown as CommentsHead,
    comment: (n: number) => head('comment-revision', { threadId: id(3), commentId: id(n),
      provenance: { registration: { principal: 'p1', registeredAt: 1 } }, body: { text: `c${n}`, codec: {} } }) as unknown as CommentsHead,
  };
};

// Realistic cursors: pre-0.30 pages by the raw chain key (`comments-chain-v1:<sha256hex>`), 0.30 by base64url {v:1, createdAt, commentId}.
const chainCursor = (n: number) => `comments-chain-v1:${n.toString(16).padStart(64, '0')}`;
const v030Cursor = Buffer.from(JSON.stringify({ v: 1, createdAt: 1, commentId: id(2) }), 'utf8').toString('base64url');

test('W-030 400s outside the single restart attempt propagate immediately, the HTTP error unchanged', async () => {
  const { resource, annotation, thread, comment } = w030();
  const ctx = { scope, pageId: resource.id, releaseId: id(9) };
  const l1 = { records: [annotation, thread], nextCursor: null };
  const page1 = { records: [comment(4)], nextCursor: chainCursor(2) };
  const baulk = (status: number, code: string) => Object.assign(new Error('baulk'), { status, code });
  const refused = baulk(400, 'invalid-request');
  // Mixed-version fleet: the refused page-2 read hits a 0.30 node, any retry an old one. One sub-case
  // per refusal shape, keyed by the failing read signature: page 1 carries no cursor, a 0.30 cursor is
  // not pre-0.30, by-resource never restarts, a 400 with another code and another status with code
  // invalid-request both propagate, and a second refusal after the one restart rethrows the reader error itself.
  const modern = `by-thread:${v030Cursor}`;
  const thread2 = `by-thread:${chainCursor(2)}`;
  const chain1 = `by-resource:${chainCursor(1)}`;
  for (const [script, expected] of [
    [{ 'by-resource:': l1, 'by-thread:': refused }, ['by-resource:', 'by-thread:']],
    [{ 'by-resource:': l1, 'by-thread:': { records: [comment(4)], nextCursor: v030Cursor }, [modern]: refused }, ['by-resource:', 'by-thread:', modern]],
    [{ 'by-resource:': { records: [annotation, thread], nextCursor: chainCursor(1) }, [chain1]: refused }, ['by-resource:', chain1]],
    [{ 'by-resource:': l1, 'by-thread:': page1, [thread2]: baulk(400, 'other-request') }, ['by-resource:', 'by-thread:', thread2]],
    [{ 'by-resource:': l1, 'by-thread:': page1, [thread2]: baulk(503, 'invalid-request') }, ['by-resource:', 'by-thread:', thread2]],
    [{ 'by-resource:': l1, 'by-thread:': page1, [thread2]: refused }, ['by-resource:', 'by-thread:', thread2, 'by-thread:', thread2]],
  ] as Array<[Record<string, { records: readonly CommentsHead[]; nextCursor: string | null } | Error>, string[]]>) {
    const reads: string[] = [];
    await assert.rejects(fetchThreads(async (list: { kind: string }, cursor: string | null) => {
      const key = `${list.kind}:${cursor ?? ''}`; reads.push(key);
      const step = script[key]; if (step instanceof Error) throw step; return step;
    }, ctx), (error: unknown) => error === script[expected.at(-1)!]);
    assert.deepEqual(reads, expected);
  }
});

test('W-030 a real HTTP 400 invalid-request through the reader client restarts the legacy by-thread cursor', async (t) => {
  const { annotation, thread, comment } = w030();
  // list()'s own read()/expectOk() over a stubbed mount: the pre-0.30 by-thread page 2 answers a
  // real 400 {"code":"invalid-request"}, so the restart needs both status and code at assemble.ts.
  globalThis.localStorage ??= { getItem: () => null, setItem: () => undefined } as unknown as Storage;
  const { openReaderComments } = await import('../shell/svelte/src/reader-comments.ts');
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const calls: string[] = []; let page2 = 0; const real = fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url.includes('by-resource') ? 'by-resource' : url.includes('/comments?') ? `comments${url.includes('cursor=') ? ':page2' : ''}`
      : url.includes('/lifecycle') ? 'lifecycle' : 'labels');
    if (url.includes('/labels')) return json({});
    if (url.includes('/lifecycle')) return json({ records: [], nextCursor: null });
    if (url.includes('by-resource')) return json({ records: [annotation, thread], nextCursor: null });
    if (!url.includes('cursor=')) return json({ records: [comment(4)], nextCursor: chainCursor(2) });
    return page2++ === 0 ? json({ code: 'invalid-request' }, 400) : json({ records: [comment(5)], nextCursor: null });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const context = { scope, resource: pageResource, principal: 'p1', canComment: true, releaseId: id(9),
    bodyCodec: { format: 'text', codecId: 'text', specDigest: 'd', extensions: [] as readonly string[] }, attribution: {}, lifecycle: true };
  const rows = await openReaderComments(page.id, id(9), context).list();
  assert.deepEqual(calls, ['by-resource', 'comments', 'comments:page2', 'comments', 'comments:page2', 'lifecycle', 'labels']);
  assert.deepEqual(rows.map((row) => row.body), ['c4', 'c5']);
});

// G1: the release id the browser pins into anchor.renderVersion (ctx.releaseId, from reader.select) is the id
// the artifacts publish operation returns, so threadReleaseId on the publisher read path equals it.
test('G1 threadReleaseId equals the releaseId returned by the artifacts publish operation', { skip: !process.env.DATABASE_URL }, async (t) => {
  const url = process.env.DATABASE_URL!;
  const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof import('pg');
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
  const dbName = `pages_g1_${process.pid}_${Date.now()}`;
  try { await admin.query(`CREATE DATABASE ${dbName}`); }
  finally { await admin.end(); }
  // Unique per run, so concurrent runs never collide; left for the disposable CI database to discard
  // (a teardown drop would race the pools this test still holds open).
  const databaseUrl = new URL(`/${dbName}`, url).href;
  const db = new Pool({ connectionString: databaseUrl, max: 2 });
  let importEnv: Awaited<ReturnType<typeof importEmptyPreprod>>;
  try {
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
      ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
    await db.query(entries[0].sql);
    await db.query(buildInstallScript('pages_app', entries));
    importEnv = await importEmptyPreprod(db);
  } finally { await db.end(); }
  const { driver, close } = createCommentsPgDriver(databaseUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const env = { PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test',
    PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl,
    COMMENTS_CURSOR_KEY: '03'.repeat(32), ...importEnv };
  const serverEnv = { ...env };  // the server scrubs secrets from the env object it receives
  const server = createPagesServer({ env: serverEnv });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const owner = await signIn(call, (u) => idp.authorize(u, { claims: { sub: 'owner', name: 'Page Owner', email: 'owner@example.test' } }));
  const commentedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>');
  const first = await publishAndRead(call, owner, testHtml, commentedHtml);
  const { artifactId, post } = first;

  // A second release through the artifacts publish operation (what MCP artifacts_publish runs): its returned id is the witness.
  const host = openPagesArtifacts(env);
  assert.ok(host);
  t.after(() => host.close());
  await host.ready();
  const actor = { iss: idp.issuer, sub: 'owner', name: 'Page Owner', email: 'owner@example.test', emailVerified: true,
    exp: Math.floor(Date.now() / 1000) + 600, admin: false, scopes: ['pages:artifacts:read', 'pages:artifacts:write'] };
  const published = await host.handle({ method: 'POST', path: '/publish', body: { artifactId, idempotencyKey: 'g1-second',
    expectedCurrentReleaseId: first.releaseId,
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>Second</title>' }] } }, actor);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const publishedReleaseId = (published.body as { output: { releaseId: string } }).output.releaseId;
  assert.notEqual(publishedReleaseId, first.releaseId);

  // The comments authority page open (browser path) pins this same id as the context releaseId.
  const headers = { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' };
  const context = await call(`/api/comments/${artifactId}/context`, { headers });
  assert.equal(context.status, 200, context.body);
  const contextReleaseId = (JSON.parse(context.body) as { releaseId: string }).releaseId;
  assert.equal(contextReleaseId, publishedReleaseId);

  const principal = userKeyFor(idp.issuer, 'owner');
  const resource = { scope: { tenantId: 'pages-preprod', workspaceId: `personal:${principal}` }, namespace: 'artifacts', kind: 'artifact', id: artifactId };
  // The browser stamps renderVersion from the context payload (reader-comments.ts), so feed what /context returned.
  await seedThread(post, resource, id(3), id(5), contextReleaseId, 'on-second-release');

  // Publisher read path, wired as app.ts wires it, over the same database.
  const reader = createPagesReader(host.readerHost, site, Buffer.from(env.READER_TICKET_HMAC_KEY, 'hex'));
  const authority = createArtifactCommentsAuthority(host.readerHost, reader);
  const comments = openPagesComments(env, { capabilities: authority.capabilities, resolver: authority.resolver,
    decisions: { resolve: async () => null } }, { authority, artifactAuthority: true });
  t.after(() => comments.close());
  const read = await comments.listArtifactComments({ ...actor, sessionId: undefined }, artifactId);
  assert.ok(read);
  assert.equal(read.rows.length, 1);
  assert.equal(read.rows[0].body, 'on-second-release');
  assert.equal(read.rows[0].threadReleaseId, publishedReleaseId);
  assert.notEqual(read.rows[0].threadReleaseId, first.releaseId);

  // The real MCP path end to end, with a token shaped like an IdP access token: no email, no email_verified.
  const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:read', client_id: 'h2a' });
  const mcp = await call('/api/v1/mcp/apps/pages', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_comments_list', arguments: { artifactId } } }) });
  assert.equal(mcp.status, 200, mcp.body);
  const listed = (JSON.parse(mcp.body) as { result: { isError: boolean; structuredContent: { items: { body: string; threadReleaseId: string }[] } } }).result;
  assert.equal(listed.isError, false, JSON.stringify(listed));
  assert.deepEqual(listed.structuredContent.items.map((item) => [item.body, item.threadReleaseId]), [['on-second-release', publishedReleaseId]]);

  // The client of the page, against this server. The database refuses the first try of each request
  // before or after it has recorded it: the page sends the same request again, and nothing is doubled.
  Object.assign(globalThis, { window: globalThis.window ?? { innerWidth: 800, innerHeight: 600 } });
  globalThis.localStorage ??= { getItem: () => null, setItem: () => undefined } as unknown as Storage;
  const { openReaderComments } = await import('../shell/svelte/src/reader-comments.ts');
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const refusals = [{ code: 'comments_unavailable', cause: 'unavailable' }, { code: 'incomplete' }];
  const sent: string[] = [];
  let refused = (_attempt: number, _write: boolean): object | undefined => undefined;
  let recorded = true;
  globalThis.fetch = (async (path: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    if (!String(path).startsWith('/api/comments/')) return real(path, init); // the server's own requests
    const request = `${init.method} ${path} ${init.body ?? ''}`;
    const attempt = sent.filter((one) => one === request).length;
    sent.push(request);
    const refusal = refused(attempt, init.method === 'POST');
    const answer = !refusal || recorded ? await call(path, { ...init, headers: { ...headers, ...init.headers } }) : undefined;
    return refusal ? Response.json(refusal, { status: 503 }) : new Response(answer!.body, { status: answer!.status });
  }) as unknown as typeof fetch;
  const page = openReaderComments(artifactId, contextReleaseId, JSON.parse(context.body));
  const bodies = async () => (await page.list()).map(({ body }) => body).toSorted();
  for (const [refusal, stored] of [[refusals[0], true], [refusals[1], false]] as const) {
    const text = `${stored ? 'recorded' : 'not recorded'} before the refusal`;
    const expected = [...await bodies(), text].toSorted();
    recorded = stored;
    refused = (attempt, write) => write && attempt === 0 ? refusal : undefined;
    sent.length = 0;
    await page.create({ body: text, sectionKey: 'hero' } as Parameters<typeof page.create>[0]);
    assert.equal(sent.length, 6, `${text}: two tries for each of the three writes`);
    let failRead = true;
    refused = (_attempt, write) => {
      if (write || !failRead) return;
      failRead = false;
      return refusal;
    };
    assert.deepEqual(await bodies(), expected, `${text}: read at the second try`);
    assert.equal(sent.filter((request) => request.includes('/threads/by-resource')).length, 2);
    refused = () => undefined;
    assert.deepEqual(await bodies(), expected, text);
  }
  // Three tries at most, and none for another cause: the page then says that the comment failed, and keeps its text.
  for (const [refusal, tries] of [[refusals[0], 3], [{ code: 'comments_unavailable', cause: null }, 1], [{ code: 'upload_busy' }, 1]] as const) {
    refused = (_attempt, write) => write ? refusal : undefined;
    recorded = false;
    sent.length = 0;
    await assert.rejects(page.create({ body: 'refused', sectionKey: 'hero' } as Parameters<typeof page.create>[0]), { status: 503 });
    assert.equal(sent.length, tries, JSON.stringify(refusal));
  }
  // The connection is lost once the comment is recorded: posted again by the person, the draft is still one comment.
  recorded = true;
  let lost = true;
  const answering = globalThis.fetch;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const response = await answering(path, init);
    if (init.method === 'POST' && path.endsWith(`${artifactId}/`) && lost) throw new TypeError('fetch failed');
    return response;
  }) as typeof fetch;
  refused = () => undefined;
  const [{ threadId }] = await page.list();
  for (const [text, write] of [
    ['created, then lost', () => page.create({ body: 'created, then lost', sectionKey: 'hero' } as Parameters<typeof page.create>[0])],
    ['replied, then lost', () => page.reply(threadId, 'replied, then lost')],
  ] as const) {
    const expected = [...await bodies(), text].toSorted();
    lost = true;
    await assert.rejects(write, TypeError);
    Object.assign(window, { innerWidth: window.innerWidth + 100 });
    assert.deepEqual(await bodies(), expected, `${text}: it was recorded`);
    lost = false;
    await write();
    assert.deepEqual(await bodies(), expected, text);
    // After a definitive answer, the same text is a new comment.
    await write();
    assert.deepEqual(await bodies(), [...expected, text].toSorted(), `${text}: posted twice on purpose`);
  }
});

// Return-flow scenario through the real MCP comments tool: owner and non-owner comments, an edit, a stale
// release, an archived thread and cursor pagination. PAGES_RETURN_FLOW_FIXTURE_OUT=<path|1> records the calls.
test('return flow: owner, non-owner, edited, stale and archived comments through artifacts_comments_list', { skip: !process.env.DATABASE_URL }, async (t) => {
  const url = process.env.DATABASE_URL!;
  const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof import('pg');
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
  const dbName = `pages_rf2_${process.pid}_${Date.now()}`;
  try { await admin.query(`CREATE DATABASE ${dbName}`); }
  finally { await admin.end(); }
  // One teardown, in order: HTTP server, host, editor, then the database. The server ends its own pools
  // without waiting for them, so the drop waits until every session has left: a forced drop that cuts a
  // live session raises an uncaught error in its pool. FORCE only covers a session left by a broken run.
  const dropDatabase = async () => {
    const maintenance = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
    try {
      for (let tries = 0; tries < 50; tries += 1) {
        const { rows } = await maintenance.query('SELECT count(*)::int AS live FROM pg_stat_activity WHERE datname = $1', [dbName]);
        if (rows[0].live === 0) break;
        await delay(100);
      }
      await maintenance.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally { await maintenance.end(); }
  };
  const closeQuietly = async (opened: { close(): Promise<void> } | undefined) => {
    try { await opened?.close(); } catch (error) { if (!connectionClosed(error)) throw error; }
  };
  const databaseUrl = new URL(`/${dbName}`, url).href;
  const db = new Pool({ connectionString: databaseUrl, max: 2 });
  let importEnv: Awaited<ReturnType<typeof importEmptyPreprod>>;
  try {
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
      ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
    await db.query(entries[0].sql);
    await db.query(buildInstallScript('pages_app', entries));
    importEnv = await importEmptyPreprod(db);
  } finally { await db.end(); }
  const { driver, close } = createCommentsPgDriver(databaseUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const env = { PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test',
    PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl,
    COMMENTS_CURSOR_KEY: '03'.repeat(32), ...importEnv };
  const server = createPagesServer({ env: { ...env } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let host: ReturnType<typeof openPagesArtifacts>;
  let editor: ReturnType<typeof openPagesComments> | undefined;
  t.after(async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections();
      });
      await closeQuietly(host);
      await closeQuietly(editor);
    } finally { await dropDatabase(); }
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const sign = (sub: string) => signIn(call, (u) => idp.authorize(u, { claims: { sub, name: sub, email: `${sub}@example.test` } }));
  const owner = await sign('owner');
  const guest = await sign('guest');
  const commentedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>');
  const first = await publishAndRead(call, owner, testHtml, commentedHtml);
  const { artifactId, post } = first;

  // Share with a second user as commenter; that user reads the page (reader consent) before the next release.
  assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
  await readPublishedPage(call, guest, artifactId, { grantConsent: true, expectedHtml: commentedHtml });

  const principal = userKeyFor(idp.issuer, 'owner');
  const resource = { scope: { tenantId: 'pages-preprod', workspaceId: `personal:${principal}` }, namespace: 'artifacts', kind: 'artifact', id: artifactId };
  // 4. Owner comment on what is still the current release; the next publish makes it stale. The server only
  // admits comments pinned to the current release, so a stale thread is necessarily created before the new publish.
  await seedThread(post, resource, id(30), id(31), first.releaseId, 'Remarque sur la release precedente', id(32));

  host = openPagesArtifacts(env);
  assert.ok(host);
  await host.ready();
  const actor = { iss: idp.issuer, sub: 'owner', name: 'Page Owner', email: 'owner@example.test', emailVerified: true,
    exp: Math.floor(Date.now() / 1000) + 600, admin: false, scopes: ['pages:artifacts:read', 'pages:artifacts:write'] };
  const published = await host.handle({ method: 'POST', path: '/publish', body: { artifactId, idempotencyKey: 'rf2-second',
    expectedCurrentReleaseId: first.releaseId,
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>Second</title>' }] } }, actor);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const publishedReleaseId = (published.body as { output: { releaseId: string } }).output.releaseId;
  const previousReleaseId = first.releaseId;
  assert.notEqual(publishedReleaseId, previousReleaseId);

  const mount = `/api/comments/${artifactId}`;
  const postAs = (cookie: string): Post => (path, body) => call(path, { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const guestPost = postAs(guest);
  const answer = 'Réponse : D1 A · D2 B';

  // 1. Owner comment on the current release.
  const c1 = await seedThread(post, resource, id(10), id(11), publishedReleaseId, 'Réponse : D1 A · D2 A', id(12));
  // 2. Non-owner comment through the browser routes (commenter role).
  await seedThread(guestPost, resource, id(20), id(21), publishedReleaseId, 'Commentaire du second utilisateur', id(22));
  // 3. Owner edit (revision) of comment 1. The browser mount only admits creations, so the revision goes
  // straight to the comments runtime (revise capability), with ports that admit the owner principal alone.
  editor = openPagesComments(env, { capabilities: { check: async (who: string) => who === principal },
    resolver: { resolve: async () => 'exact' }, decisions: { resolve: async () => null } } as never);
  const runtime = await editor.opened!;
  const day = new Date().toISOString().slice(0, 10);
  const grant = { token: 'pages:' + createHash('sha256').update(JSON.stringify(['grant-v1', resource.scope.tenantId, resource.scope.workspaceId, principal, ['read', 'write'], '1', '1', day])).digest('hex'),
    moduleId: 'comments', scope: resource.scope, principalId: principal, operations: ['read', 'write'] as const,
    issuer: 'pages', authorityRevision: '1', policyRevision: '1', moduleAuthority: null,
    lifetime: { kind: 'lease' as const, expiresAt: new Date(Date.parse(day) + (24 * 60 + 10) * 60_000).toISOString() } };
  await runtime.storageRoot.bindNew(grant as never);
  const edited = await runtime.fetch(grant as never, new Request(`https://pages.test/${id(11)}/revisions`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: resource.scope, idempotencyKey: 'rf2-edit-1', decisionRef: '',
      expected: { kind: 'revision', revisionHash: c1.commentHash }, content: { threadId: id(10), commentId: id(11), parentCommentId: null,
        structureRevision: { id: id(10), hash: c1.threadHash }, annotationPin: { annotationId: id(12), revisionHash: c1.annHash },
        body: { text: answer, codec: BODY_CODEC }, provenance: { attribution: ATTRIBUTION } } }) }));
  assert.equal(edited.status, 200, await edited.text());
  // 5. Owner comment on the current release, then its thread is archived (shared archive).
  await seedThread(post, resource, id(40), id(41), publishedReleaseId, 'Fil archive', id(42));
  const archive = await post(`${mount}/threads/${id(40)}/lifecycle`, { scope: resource.scope, objectKind: 'thread', objectId: id(40),
    action: 'archive', archiveKind: 'shared', reason: null, decisionRef: '', idempotencyKey: 'rf2-archive-1',
    expected: { kind: 'creation', aggregateVersion: 0 } });
  assert.equal(archive.status, 200, archive.body);

  // 6. The real MCP tool, with an IdP-shaped access token, paged with limit 2.
  const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:read', client_id: 'h2a' });
  type Item = { commentId: string; threadId: string; threadReleaseId: string; isOwner: boolean; createdAt: string; editedAt: string | null; archived: boolean; body: string };
  type Listed = { isError: boolean; structuredContent: { items: Item[]; nextCursor: string | null } };
  const calls: Array<{ request: unknown; response: unknown }> = [];
  let rpcId = 0;
  const list = async (args: Record<string, unknown>) => {
    const params = { name: 'artifacts_comments_list', arguments: { artifactId, ...args } };
    const mcp = await call('/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params }) });
    assert.equal(mcp.status, 200, mcp.body);
    const response = JSON.parse(mcp.body) as { result: Listed };
    assert.equal(response.result.isError, false, mcp.body);
    calls.push({ request: params, response });
    return response.result.structuredContent;
  };
  const pages: Array<Awaited<ReturnType<typeof list>>> = [];
  const seenCursors = new Set<string>();
  let since: string | undefined;
  for (;;) {
    const page = await list({ limit: 2, ...(since ? { since } : {}) });
    pages.push(page);
    // The store has no monotonic sequence, so the server never answers null once items exist: an
    // exhausted read resumes 120 s earlier (items repeat) and the cursor chain cycles back to a
    // cursor already handed out. A repeated (or null) nextCursor is the stop signal — the same
    // rule fetchThreads uses in assemble.ts — not a page cap.
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
    if (pages.length > 8) assert.fail('artifacts_comments_list never signalled exhaustion: the cursor chain did not repeat');
    seenCursors.add(page.nextCursor);
    since = page.nextCursor;
  }
  assert.equal(pages.length, 3, 'two exact pages, then the overlapping resume of the exhausted read');
  const pageIds = pages.map((page) => page.items.map((item) => item.commentId));
  // Activity order is editedAt ?? createdAt, then commentId (comments-tool.ts): the stale comment
  // (created before the second publish), the guest comment, the edited owner comment (the edit
  // moves it past the guest comment), then the archived one.
  assert.deepEqual(pageIds, [[id(31), id(21)], [id(11), id(41)], [id(31), id(21)]]);
  // Page 2 resumes exactly after page 1: no item repeats, and both pages together cover all four.
  assert.deepEqual([...pageIds[0], ...pageIds[1]].sort(), [id(11), id(21), id(31), id(41)].sort());
  // The exhausted read resumes 120 s earlier, so page 3 repeats exactly page 1's items.
  assert.deepEqual(pageIds[2], pageIds[0]);
  // Cursor values per the server contract (comments-tool.ts): a full page with more behind resumes
  // exactly after its last item; an exhausted read resumes COMMENTS_CURSOR_OVERLAP_MS (120 s)
  // earlier with an empty commentId tiebreak.
  const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [number, number, string];
  const activityOf = (item: Item) => Date.parse(item.editedAt ?? item.createdAt);
  const lastOf = (index: number) => pages[index].items.at(-1)!;
  assert.deepEqual(decode(pages[0].nextCursor!), [1, activityOf(lastOf(0)), lastOf(0).commentId]);
  assert.deepEqual(decode(pages[1].nextCursor!), [1, activityOf(lastOf(1)) - 120_000, '']);
  // Exhaustion surfaces as a cursor the caller has already seen: page 3 hands back page 1's
  // cursor, which is what ends the polling loop above instead of paginating forever.
  assert.equal(pages[2].nextCursor, pages[0].nextCursor);
  const items = new Map(pages.flatMap((page) => page.items).map((item) => [item.commentId, item]));
  assert.equal(items.size, 4);
  const owned = items.get(id(11))!;
  assert.deepEqual([owned.body, owned.isOwner, owned.threadReleaseId, owned.archived], [answer, true, publishedReleaseId, false]);
  assert.notEqual(owned.editedAt, null);
  const guestItem = items.get(id(21))!;
  assert.deepEqual([guestItem.body, guestItem.isOwner, guestItem.editedAt, guestItem.threadReleaseId],
    ['Commentaire du second utilisateur', false, null, publishedReleaseId]);
  const stale = items.get(id(31))!;
  assert.equal(stale.threadReleaseId, previousReleaseId);
  assert.equal(stale.isOwner, true);
  assert.equal(items.get(id(41))!.archived, true);
  assert.equal(items.get(id(41))!.threadReleaseId, publishedReleaseId);

  const out = process.env.PAGES_RETURN_FLOW_FIXTURE_OUT;
  if (out) {
    const { writeFileSync } = await import('node:fs');
    const target = out === '1' ? new URL('../../../return-flow-fixture-2.json', import.meta.url) : out;
    writeFileSync(target, JSON.stringify({
      scenario: {
        description: 'Disposable test database, real server code, IdP-shaped access token (no email claim). Test data, not production.',
        steps: [
          { step: 1, who: 'owner', what: 'comment on the current release', commentId: id(11), threadId: id(10), body: answer },
          { step: 2, who: 'guest (commenter role, reader consent granted)', what: 'comment through the browser routes', commentId: id(21), threadId: id(20) },
          { step: 3, who: 'owner', what: 'edit (revision) of comment 1, so editedAt is set', commentId: id(11) },
          { step: 4, who: 'owner', what: 'comment created while release 1 was current (before release 2 was published), so threadReleaseId is the previous release (stale)', commentId: id(31), threadId: id(30) },
          { step: 5, who: 'owner', what: 'comment then thread archived (shared archive)', commentId: id(41), threadId: id(40) },
          { step: 6, what: 'artifacts_comments_list with limit 2; page 2 uses since=nextCursor of page 1 (exact resume); page 3 uses since=nextCursor of page 2 (exhausted read, resumes 120 s earlier, so items repeat)' },
        ],
        artifactId,
      },
      witness: { publishedReleaseId, previousReleaseId },
      calls,
    }, null, 2) + '\n');
  }
});
