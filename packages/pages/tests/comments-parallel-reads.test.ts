import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, testHtml } from './fixtures/v0/server-http.ts';
import { shareKeyFor } from '../server/comments/comments.ts';

test('only the same browser reader, session, release, rights, page and query share a listing key', () => {
  const pageId = '11111111-1111-4111-8111-111111111111', threadId = '22222222-2222-4222-8222-222222222222';
  const scope = { tenantId: 'tenant', workspaceId: 'personal:owner' };
  const pageFor = (shareId?: string, over: object = {}) => ({ shareId, pageId, releaseId: 'rel-1', scope,
    resource: { scope, namespace: 'artifacts', kind: 'artifact', id: pageId }, ...over }) as unknown as Parameters<typeof shareKeyFor>[0];
  const byResource = `?namespace=artifacts&kind=artifact&id=${pageId}&limit=100`;
  const base = shareKeyFor(pageFor('reader-a'), '/threads/by-resource', byResource);
  assert.ok(base);
  assert.equal(shareKeyFor(pageFor('reader-a'), '/threads/by-resource', byResource), base);
  assert.notEqual(shareKeyFor(pageFor('reader-b'), '/threads/by-resource', byResource), base, 'another person or session');
  assert.notEqual(shareKeyFor(pageFor('reader-a'), '/threads/by-resource', byResource.replace('limit=100', 'limit=50')), base, 'another query');
  assert.notEqual(shareKeyFor(pageFor('reader-a', { scope: { tenantId: 'other', workspaceId: scope.workspaceId } }),
    '/threads/by-resource', byResource), base, 'another scope');
  assert.equal(shareKeyFor(pageFor(undefined), '/threads/by-resource', byResource), null,
    'no browser share id: trusted, principal and internal reads never share');
  for (const tail of ['/context', '/labels', '/export', `/${threadId}`, `/threads/${threadId}`,
    `/threads/${threadId}/lifecycle`, `/${threadId}/revisions`]) {
    assert.equal(shareKeyFor(pageFor('reader-a'), tail, '?limit=100'), null, tail);
  }
  assert.ok(shareKeyFor(pageFor('reader-a'), `/threads/${threadId}/comments`, '?limit=100'), 'the per-thread listing shares');
  assert.equal(shareKeyFor(pageFor('reader-a'), '/threads/by-resource',
    '?namespace=artifacts&kind=artifact&id=99999999-9999-4999-8999-999999999999&limit=100'), null, 'a foreign resource is refused');
});

// 701 measured for one opening of a page with 4 comments; 1621 when the rights were asked again for each record.
const QUERIES_PER_OPENING = 750;
// The database of the deployed site answers over a network; the one of the tests is in the next container.
const ROUND_TRIPS_MS = [0, 1, 3];

test('several people opening a page at once all read its comments',
  { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 300_000 }, async (t) => {
    const { call, sign } = await startReaderStack(t, 'pages_parallel_reads');
    const owner = await sign('owner', 'Ada Owner');
    const guestCookie = await sign('guest', 'Gus Guest');
    const html = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
    const { artifactId, post } = await publishAndRead(call, owner, testHtml, html);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml: html });
    const mine = await commentsClient(call, owner, artifactId);
    const guest = await commentsClient(call, guestCookie, artifactId);
    for (let n = 0; n < 4; n += 1) await mine.create(`comment ${n}`);

    // The server runs in this process: every query is counted and answers after the round trip.
    let roundTrip = 0;
    let queries = 0;
    let failed: Record<string, number> = {};
    // Refuses the matching queries, this many times, as PostgreSQL does for two transactions that collide.
    let refusal: { match: RegExp; left: number; hits: number } | undefined;
    const query = pg.Client.prototype.query as unknown as (...args: unknown[]) => unknown;
    // Holds the answer of the matching queries, this many times.
    let stall: { match: RegExp; left: number; ms: number } | undefined;
    // Connections between BEGIN ISOLATION LEVEL SERIALIZABLE and COMMIT or ROLLBACK, in flight at once.
    let openTx = 0;
    let peakTx = 0;
    t.mock.method(pg.Client.prototype, 'query', function (this: unknown, ...args: unknown[]) {
      queries += 1;
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
      if (/^BEGIN ISOLATION LEVEL SERIALIZABLE/.test(text)) peakTx = Math.max(peakTx, openTx += 1);
      else if (/^(COMMIT|ROLLBACK)\b/.test(text)) openTx = Math.max(0, openTx - 1);
      if (refusal?.match.test(text)) {
        refusal.hits += 1;
        if ((refusal.left -= 1) >= 0) {
          const error = Object.assign(new Error('could not serialize access'), { code: '40001' });
          const callback = args.at(-1);
          return typeof callback === 'function' ? void setImmediate(() => callback(error)) : Promise.reject(error);
        }
      }
      const wait = stall?.match.test(text) && (stall.left -= 1) >= 0 ? stall.ms : roundTrip;
      const note = (error: unknown) => {
        const { code, message } = error as { code?: string; message?: string };
        failed[code ?? message ?? 'unknown'] = (failed[code ?? message ?? 'unknown'] ?? 0) + 1;
      };
      const done = args.at(-1);
      if (typeof done === 'function') {
        args[args.length - 1] = (error: unknown, result: unknown) => {
          if (error) note(error);
          setTimeout(() => done(error, result), wait);
        };
        return query.apply(this, args);
      }
      const answer = query.apply(this, args);
      return answer instanceof Promise ? answer.then(async (result) => { await delay(wait); return result; },
        (error) => { note(error); throw error; }) : answer;
    });

    const { namespace, kind, id } = mine.context.resource;
    // What the reader page asks when it opens.
    const open = async (person: typeof mine) => {
      const statuses: string[] = [];
      const get = async (tail: string) => {
        const answer = await person.get(tail).catch((error: Error) => ({ status: error.message.slice(0, 24), body: '' }));
        statuses.push(`${tail.split('?')[0].split('/').at(-1) || 'comments'} ${answer.status}`);
        return answer;
      };
      await get('/context');
      const listed = await get(`/threads/by-resource?namespace=${namespace}&kind=${kind}&id=${id}&limit=100`);
      if (listed.status !== 200) return statuses;
      const threads = (JSON.parse(listed.body).records as { kind: string; threadId: string }[])
        .filter((record) => record.kind === 'thread-structure-revision').map(({ threadId }) => threadId);
      await Promise.all(threads.map((threadId) => get(`/threads/${threadId}/comments?limit=100`)));
      await Promise.all(threads.map((threadId) => get(`/threads/${threadId}/lifecycle?limit=100`)));
      return statuses;
    };
    const refused: string[] = [];
    for (roundTrip of ROUND_TRIPS_MS) {
      for (const people of [1, 3, 9]) {
        queries = 0;
        failed = {};
        const at = performance.now();
        const statuses = (await Promise.all(Array.from({ length: people }, (_, n) => open(n % 2 ? mine : guest)))).flat();
        const bad = statuses.filter((status) => !status.endsWith(' 200'));
        t.diagnostic(`${people} openings, ${roundTrip} ms a query: ${queries} queries, ${Math.round(performance.now() - at)} ms, ` +
          `${bad.length} of ${statuses.length} reads refused ${JSON.stringify([...new Set(bad)])}, SQLSTATE ${JSON.stringify(failed)}`);
        refused.push(...bad);
        assert.ok(queries <= people * QUERIES_PER_OPENING, `${queries} queries for ${people} openings`);
      }
    }
    assert.deepEqual(refused, []);

    // Two transactions that collide: a read is made again, a write never is.
    roundTrip = 0;
    const listing = `/threads/by-resource?namespace=${namespace}&kind=${kind}&id=${id}&limit=100`;
    const grants = /INSERT INTO\s+\S*grants/i;
    const log = t.mock.method(console, 'error', () => undefined);
    const finalFailures = () => log.mock.calls.map(({ arguments: [line] }) => String(line)).filter((line) => line.includes('comments_read_failed'));
    refusal = { match: grants, left: 2, hits: 0 };
    assert.equal((await mine.get(listing)).status, 200);
    assert.equal(refusal.hits, 3);
    assert.deepEqual(finalFailures(), []);
    refusal = { match: grants, left: 9, hits: 0 };
    assert.notEqual((await mine.get(listing)).status, 200);
    assert.equal(refusal.hits, 3);
    assert.equal(finalFailures().length, 1);
    assert.match(finalFailures()[0], /"attempts":3,.*"sqlState":"40001"/);
    refusal = { match: grants, left: 1, hits: 0 };
    await assert.rejects(mine.create('sent once'));
    assert.equal(refusal.hits, 1, 'a write is not made again');
    // The role of a guest is asked once when the page is opened, then once for a whole read and at every check of a write.
    refusal = { match: /role='commenter'/, left: 0, hits: 0 };
    assert.equal((await guest.get(listing)).status, 200);
    assert.equal(refusal.hits, 2);
    refusal.hits = 0;
    await guest.create('from a guest');
    t.diagnostic(`the three writes of a new thread: the role is asked ${refusal.hits} times`);
    assert.ok(refusal.hits > 3 * 2, `${refusal.hits}`);
    refusal = undefined;

    // A transaction that runs out of the two seconds of the store, before its first query and during the read.
    for (const match of [/^BEGIN ISOLATION LEVEL SERIALIZABLE/, /^SHOW synchronous_commit/]) {
      log.mock.resetCalls();
      stall = { match, left: 1, ms: 2020 };
      const start = performance.now();
      const answer = await mine.get(listing);
      t.diagnostic(`${match}: ${answer.status} after ${Math.round(performance.now() - start)} ms, ${JSON.stringify(log.mock.calls.map(({ arguments: [line] }) => line))}`);
      assert.equal(answer.status, 200, String(match));
    }
    // The answer comes in time even when every query is slow, those before the comments included.
    log.mock.resetCalls();
    stall = { match: /./, left: Infinity, ms: 1500 };
    const start = performance.now();
    const late = await mine.get(listing);
    const took = performance.now() - start;
    stall = undefined;
    t.diagnostic(`slow database: ${late.status} after ${Math.round(took)} ms`);
    assert.deepEqual([late.status, JSON.parse(late.body).code], [503, 'incomplete']);
    assert.ok(took < 4700, `answered after ${took} ms`);
    assert.equal(finalFailures().length, 1);
    await delay(2500);
    assert.equal((await mine.get(listing)).status, 200);
    log.mock.restore();

    // Identical listing reads of one reader share a generation; each member still opened the page itself.
    // A comment just written is in the writer's next reads, and the guest reads for herself.
    const fresh = await mine.create('in the shared reads');
    const threadTail = `/threads/${fresh.threadId}/comments?limit=100`;
    const pair = await Promise.all([mine.get(threadTail), mine.get(threadTail), guest.get(threadTail)]);
    assert.deepEqual(pair.map((answer) => answer.status), [200, 200, 200]);
    for (const answer of pair) assert.ok(answer.body.includes('in the shared reads'), 'a just-written comment is read back');

    // Nine identical listings at once, the first BEGIN held 500 ms: sharing answers them in at most three
    // store reads (nine without it), and never more than three transactions are open at once.
    roundTrip = 0;
    stall = { match: /^BEGIN ISOLATION LEVEL SERIALIZABLE/, left: 0, ms: 500 };
    refusal = { match: grants, left: 0, hits: 0 };
    peakTx = 0;
    const nine = await Promise.all(Array.from({ length: 9 }, () => mine.get(listing)));
    assert.deepEqual(nine.map(({ status }) => status), Array(9).fill(200));
    assert.ok(refusal.hits <= 3, `${refusal.hits} grant inserts for nine identical listings`);
    assert.ok(peakTx <= 3, `${peakTx} transactions open at once`);
    t.diagnostic(`nine identical listings, first BEGIN held 500 ms: ${refusal.hits} grant inserts, ${peakTx} transactions at once`);
    stall = undefined;
    refusal = undefined;

    // A right that is removed is refused at the very next request.
    assert.deepEqual([...new Set(await open(guest))].filter((status) => !status.endsWith(' 200')), []);
    const [{ grantId }] = JSON.parse((await call(`/api/artifacts_list_access?pageId=${artifactId}`, { headers: { Cookie: owner } })).body) as { grantId: string }[];
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, revoke: grantId })).status, 204);
    assert.deepEqual(await open(guest), ['context 404', 'by-resource 404']);
    assert.ok((await open(mine)).every((status) => status.endsWith(' 200')));
  });
