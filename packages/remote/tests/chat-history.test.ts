import assert from 'node:assert/strict';
import { test } from 'node:test';
import { olderTurns } from '../src/ui/chat/history.ts';
import { flow } from './fixtures/ui/site.ts';
import { pageOf, weeklyReport } from './fixtures/ui/tape.ts';

const before = '89abcdef01234567';
const ask = (answer: () => Response | Promise<Response>, place?: string, signal = new AbortController().signal) =>
  olderTurns(async () => answer(), 's', 'view', place, signal);

test('a page is asked for with its view and its place, and read in its order', async () => {
  const calls: { url: string; headers: Headers }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    return Response.json({ events: pageOf(weeklyReport()), before, partial: false });
  };
  const page = await olderTurns(fetcher, 'a/b', 'private', undefined, new AbortController().signal);
  assert.equal(page.kind === 'page' && page.before, before);
  assert.deepEqual(page.kind === 'page' && page.messages.map(({ role, blocks }) => [role, blocks.length]), [['user', 1], ['assistant', 8]]);
  await olderTurns(fetcher, 'a/b', 'private', before, new AbortController().signal);
  assert.deepEqual(calls.map(({ url }) => url), ['/api/v1/chat/sessions/a%2Fb/history', '/api/v1/chat/sessions/a%2Fb/history?before=' + before]);
  assert.ok(calls.every(({ headers }) => headers.get('x-remote-view') === 'private' && !headers.has('last-event-id')), 'the live place does not move');
});

test('the past that ends inside a turn says that something is missing', async () => {
  const gapOf = async (page: object) => { const answer = await ask(() => Response.json(page)); return answer.kind === 'page' && answer.messages[0].gap; };
  const inside = pageOf(weeklyReport().slice(3));
  assert.equal(await gapOf({ events: inside, before: null, partial: true }), true);
  assert.equal(await gapOf({ events: inside, before, partial: true }), undefined, 'its beginning can still come');
  assert.equal(await gapOf({ events: pageOf(weeklyReport()), before: null, partial: true }), undefined);
});

test('half a page is dropped, as it would pass for the whole past, and can be asked for again', async () => {
  const [event] = pageOf(weeklyReport());
  for (const page of [
    {}, [], { events: [event], before: 'x' }, { events: [event] }, { events: [{ ...event, data: null }], before: null },
    { events: Array.from({ length: 49 }, () => event), before: null },
  ]) assert.equal((await ask(() => Response.json(page))).kind, 'later', JSON.stringify(page).slice(0, 60));
  for (const page of ['{"events":[', '<!doctype html><title>Sign in</title>']) assert.equal((await ask(() => new Response(page))).kind, 'later');
});

test('each refusal says whether the same can be asked again', async () => {
  const kind = async (status: number, reason?: string) => (await ask(() => Response.json({ reason }, { status }))).kind;
  assert.equal(await kind(409, 'not-live'), 'later');
  for (const reason of ['stale-cursor', 'replaced']) assert.equal(await kind(409, reason), 'restart');
  assert.equal(await kind(400, 'invalid-request'), 'restart');
  for (const [status, reason] of [[429, 'busy'], [504, 'timeout'], [503, undefined], [403, undefined]] as const) assert.equal(await kind(status, reason), 'later');
  // The pairs that the site gives (`src/server/chat-routes.ts`): a fifth waiting call, a share that may not be read.
  for (const [status, reason] of [[503, 'busy'], [403, 'forbidden']] as const) assert.equal(await kind(status, reason), 'later', reason);
  assert.equal(await kind(404, 'limit'), 'none', 'the view read all it may keep');
  assert.equal(await kind(502, 'invalid-reply'), 'none');
  assert.equal(await kind(404), 'none', 'a site that has no older turns to give');
  assert.equal((await ask(() => Promise.reject(new Error('offline')))).kind, 'later');
});

test('a request ends after 10 s, and with the view that asked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  const silent: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
    signals.push(init!.signal!);
    init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const late = olderTurns(silent, 's', 'view', undefined, new AbortController().signal);
  await flow();
  t.mock.timers.tick(9_999);
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  assert.equal((await late).kind, 'later');
  const view = new AbortController();
  const dropped = olderTurns(silent, 's', 'view', undefined, view.signal);
  view.abort();
  assert.equal((await dropped).kind, 'later');
});
