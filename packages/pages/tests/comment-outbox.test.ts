import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryBackend, openKeptStore } from '../../site-header/src/kept.ts';
import {
  OUTBOX_RETRY_DELAY_MS, createCommentOutbox,
} from '../shell/svelte/src/outbox.ts';
import type { PreparedCreate, PreparedReply } from '../shell/svelte/src/reader-comments.ts';

const person = 'aaaa1111aaaa1111';
const pageId = '11111111-1111-4111-8111-111111111111';
const releaseV1 = '22222222-2222-4222-8222-222222222221';
const scope = { tenantId: 'pages-test', workspaceId: 'personal:alice' };
const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: pageId };

const makeReply = (id: string, text = 'Exact reply text', releaseId = releaseV1): PreparedReply => ({
  kind: 'reply', pageId, releaseId, scope, resource,
  threadId: '33333333-3333-4333-8333-333333333333', commentId: id, text,
  commentBody: JSON.stringify({ scope, content: { commentId: id, body: { text } }, idempotencyKey: `comment:${id}:1` }),
});

const makeCreate = (id: string, text = 'Exact note text', releaseId = releaseV1): PreparedCreate => ({
  kind: 'create', pageId, releaseId, scope, resource,
  annotationId: '44444444-4444-4444-8444-444444444444',
  threadId: '55555555-5555-4555-8555-555555555555',
  commentId: id, text, quote: 'Quoted passage',
  annotationBody: JSON.stringify({ scope, content: { annotationId: '44444444-4444-4444-8444-444444444444' }, idempotencyKey: `annotation:${id}:1` }),
  threadBody: JSON.stringify({ scope, content: { threadId: '55555555-5555-4555-8555-555555555555' }, idempotencyKey: `thread:${id}:1` }),
  commentTemplate: {
    scope, decisionRef: '', expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: `comment:${id}:1`,
    threadId: '55555555-5555-4555-8555-555555555555', commentId: id,
    body: { text, codec: { format: 'text/plain', codecId: 'plain-v1', specDigest: 'd', extensions: [] } },
    provenance: { attribution: { kind: 'human' } },
  },
});

test('the same bytes and release header are sent the second time for create and reply', async () => {
  const backend = createMemoryBackend();
  const kept = openKeptStore({ installed: true, backend, channel: null, now: () => 1_000 });
  const calls: Array<{ url: string; release: string | null; mark: string | null; body: string }> = [];
  let attempt = 0;
  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), release: headers.get('x-pages-release'), mark: headers.get('x-pages-person'), body: String(init?.body ?? '') });
    attempt += 1;
    if (String(input).endsWith('/annotations')) return Response.json({ hash: 'ann-hash-1' });
    if (String(input).endsWith('/threads')) return Response.json({ hash: 'thr-hash-1' });
    if (attempt === 3 || attempt === 7) throw new TypeError('network lost');
    return Response.json({ hash: 'com-hash-1' });
  };
  const outbox = createCommentOutbox({ kept, fetch: fetchFn, now: () => 1_000, isVisible: () => false });
  await outbox.sync({ person, sessionEndsAt: 9_000_000 });

  const createPrepared = makeCreate('c-create-1');
  assert.equal(await outbox.enqueueAndSend(createPrepared, 'Doc V1'), 'waiting');
  assert.equal(outbox.snapshot().items.length, 1);
  await outbox.drain();
  assert.equal(outbox.snapshot().items.length, 0);
  // Step 1, 2, 3 sent byte-for-byte identically on the second try, with the original release header.
  assert.equal(calls.length, 6);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(calls[i].url, calls[i + 3].url);
    assert.equal(calls[i].body, calls[i + 3].body);
    assert.equal(calls[i].release, releaseV1);
    assert.equal(calls[i + 3].release, releaseV1);
    assert.equal(calls[i].mark, person);
  }

  const replyPrepared = makeReply('c-reply-1');
  assert.equal(await outbox.enqueueAndSend(replyPrepared, 'Doc V1'), 'waiting');
  await outbox.drain();
  assert.equal(calls.length, 8);
  assert.equal(calls[6].body, replyPrepared.commentBody);
  assert.equal(calls[7].body, calls[6].body);
  assert.equal(calls[7].release, releaseV1);
  outbox.dispose(); kept.close();
});

test('401 clears copies, keeps ids hidden, and resends the same bytes once signed back in', async () => {
  const backend = createMemoryBackend();
  const kept = openKeptStore({ installed: true, backend, channel: null, now: () => 2_000 });
  const bodies: string[] = [];
  let authorized = false;
  const fetchFn: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ''));
    return authorized ? Response.json({ hash: 'ok' }) : Response.json({ code: 'unauthorized' }, { status: 401 });
  };
  const outbox = createCommentOutbox({ kept, fetch: fetchFn, now: () => 2_000, isVisible: () => false });
  await outbox.sync({ person, sessionEndsAt: 9_000_000 });
  await kept.putCopy('p1', { html: 'kept' }, { person, generation: 1 });
  const reply = makeReply('c-401');
  assert.equal(await outbox.enqueueAndSend(reply, 'Doc'), 'waiting');
  assert.equal(backend.data.copies.size, 0, '401 erases copies');
  assert.equal(outbox.snapshot().hidden, true);
  assert.equal(outbox.snapshot().sessionEnded, true);
  assert.equal(backend.data.texts.size, 1, 'record stays stored with its ids');

  authorized = true;
  await outbox.sync({ person, sessionEndsAt: 19_000_000 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1], bodies[0]);
  assert.equal(backend.data.texts.size, 0);
  outbox.dispose(); kept.close();
});

test('408, 429, 5xx wait and retry after 30 s only while visible; 409 checks listing first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const backend = createMemoryBackend();
  const kept = openKeptStore({ installed: true, backend, channel: null, now: () => 3_000 });
  let visible = true;
  const responses: Array<() => Response> = [
    () => Response.json({ code: 'rate_limited' }, { status: 429 }),
    () => Response.json({ code: 'timeout' }, { status: 408 }),
    () => Response.json({ code: 'unavailable' }, { status: 503 }),
    () => Response.json({ code: 'conflict' }, { status: 409 }),
    () => Response.json({ records: [{ kind: 'comment-revision', commentId: 'c-retry' }], nextCursor: null }),
  ];
  let fetches = 0;
  const fetchFn: typeof globalThis.fetch = async () => { fetches += 1; return responses.shift()!(); };
  const outbox = createCommentOutbox({ kept, fetch: fetchFn, now: () => 3_000, isVisible: () => visible });
  await outbox.sync({ person, sessionEndsAt: 9_000_000 });
  assert.equal(await outbox.enqueueAndSend(makeReply('c-retry'), 'Doc'), 'waiting');
  assert.equal(fetches, 1);

  // Hidden cancels the 30 s timer.
  visible = false;
  await outbox.onVisibilityChange(false);
  t.mock.timers.tick(OUTBOX_RETRY_DELAY_MS * 2);
  assert.equal(fetches, 1);

  const settle = async () => { for (let n = 0; n < 6; n += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
  // Becoming visible retries immediately (gets 408) and arms the 30 s timer.
  visible = true;
  await outbox.onVisibilityChange(true);
  await settle();
  assert.equal(fetches, 2);
  t.mock.timers.tick(OUTBOX_RETRY_DELAY_MS);
  await settle();
  assert.equal(fetches, 3);

  // Online trigger retries immediately -> 409 -> listing finds commentId -> treated as sent.
  outbox.onOnline();
  await settle();
  assert.equal(fetches, 5);
  assert.equal(outbox.snapshot().items.length, 0);
  outbox.dispose(); kept.close();
});
