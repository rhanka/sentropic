import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import type { SiteActor } from '../server/ports.ts';
import { createSiteRouter } from '../server/router.ts';
import { openPagesComments, personMark } from '../server/comments/comments.ts';
import { principalOf } from '../server/v1/sharing.ts';

const origin = 'https://preprod.pages.sent-tech.ca';
const pageId = '11111111-1111-4111-8111-111111111111';

const actorOf = (sub: string, exp = 1_800_000_000): SiteActor => ({
  iss: 'https://auth.example.test',
  sub,
  email: `${sub}@example.test`,
  emailVerified: true,
  name: sub,
  exp,
  admin: false,
  sessionId: `session-${sub}`,
});

function fakeRequest(method: string, headers: Record<string, string | string[]> = {}): IncomingMessage {
  const socket = Object.assign(new EventEmitter(), { destroyed: false });
  return Object.assign(new EventEmitter(), { method, headers, socket }) as unknown as IncomingMessage;
}

function harness(initialActor: SiteActor | null) {
  let current = initialActor;
  let commentCalls = 0;
  const route = createSiteRouter({
    shell: { render: async () => null } as never,
    auth: {
      session: async () => current,
      login: async () => new Response(null, { status: 302 }),
      callback: async () => new Response(null, { status: 302 }),
      logout: async () => Response.json({ url: '/' }),
      logoutDone: async () => new Response(null, { status: 302 }),
    },
    zip: { read: async () => [] },
    ready: async () => {},
    comments: {
      enabled: true,
      opened: null,
      route: async (_request, actor) => {
        if (!actor) return Response.json({ code: 'unauthorized' }, { status: 401 });
        commentCalls += 1;
        return Response.json({ ok: true });
      },
      listArtifactComments: async () => null,
      listArtifactCommentsAsPrincipal: async () => null,
      writeArtifactThread: async () => null,
      close: async () => {},
    },
    legacy: {
      readOnly: false,
      uploadAttemptsPerHour: 10,
      lookupAttemptsPerHour: 10,
      grantConsent: async () => {},
      hasRelease: async () => true,
      pageWrites: createKeyMutex(),
      pages: {} as never,
      reader: {} as never,
      tickets: {} as never,
      hasConsent: async () => true,
      access: {} as never,
    },
  });
  const call = (method: string, path: string, headers: Record<string, string | string[]> = {}) =>
    route({ req: fakeRequest(method, headers), origin, target: path, path });
  return { call, setActor: (next: SiteActor | null) => { current = next; }, calls: () => commentCalls };
}

test('GET /auth/me returns the person mark and session end in milliseconds', async () => {
  const alice = actorOf('alice', 1_800_123_456);
  const { call } = harness(alice);
  const response = await call('GET', '/auth/me');
  assert.equal(response.status, 200);
  const body = await response.json() as { person: string; sessionEndsAt: number; displayName: string };
  assert.equal(body.person, personMark(principalOf(alice)));
  assert.match(body.person, /^[0-9a-f]{16}$/);
  assert.equal(body.sessionEndsAt, 1_800_123_456_000);
});

test('a comment request with the mark of another person is refused before any write', async () => {
  const alice = actorOf('alice');
  const bob = actorOf('bob');
  const { call, setActor, calls } = harness(bob);
  const sameOrigin = { origin, 'sec-fetch-site': 'same-origin' };
  const markAlice = personMark(principalOf(alice));
  const markBob = personMark(principalOf(bob));

  const postRefused = await call('POST', `/api/comments/${pageId}/`, { ...sameOrigin, 'x-pages-person': markAlice });
  assert.equal(postRefused.status, 403);
  assert.deepEqual(await postRefused.json(), { code: 'person_mismatch' });
  assert.equal(calls(), 0, 'comments router must not be called when x-pages-person mismatches');

  const getRefused = await call('GET', `/api/comments/${pageId}/context`, { 'x-pages-person': markAlice });
  assert.equal(getRefused.status, 403);
  assert.deepEqual(await getRefused.json(), { code: 'person_mismatch' });
  assert.equal(calls(), 0);

  const duplicateRefused = await call('POST', `/api/comments/${pageId}/`, { ...sameOrigin, 'x-pages-person': [markBob, markAlice] });
  assert.equal(duplicateRefused.status, 403);
  assert.equal(calls(), 0);

  const postAllowed = await call('POST', `/api/comments/${pageId}/`, { ...sameOrigin, 'x-pages-person': markBob });
  assert.equal(postAllowed.status, 200);
  assert.equal(calls(), 1);

  // Older pages omit x-pages-person and continue to work as before.
  const withoutMark = await call('POST', `/api/comments/${pageId}/`, sameOrigin);
  assert.equal(withoutMark.status, 200);
  assert.equal(calls(), 2);

  // Without an active session, a comment request still answers 401.
  setActor(null);
  const signedOut = await call('POST', `/api/comments/${pageId}/`, { ...sameOrigin, 'x-pages-person': markBob });
  assert.equal(signedOut.status, 401);
  assert.equal(calls(), 2);
});

test('the comments mount checks the person before entering the page write context', async (t) => {
  const actor = actorOf('bob');
  let entered = false;
  const comments = openPagesComments({
    PAGES_COMMENTS: 'on', DATABASE_URL: 'postgres://127.0.0.1:1/pages', COMMENTS_CURSOR_KEY: '03'.repeat(32),
  }, {} as never, { readOnly: true, authority: {
    open: async () => ({
      principal: principalOf(actor), consented: true,
      withContext: () => { entered = true; throw new Error('unexpected write context'); },
    }),
  } as never });
  t.after(() => comments.close());
  const path = `/api/comments/${pageId}/`;
  const req = fakeRequest('POST', { 'x-pages-person': personMark(principalOf(actorOf('alice'))) });
  const response = await comments.route({ req, path, target: path, origin }, actor);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: 'person_mismatch' });
  assert.equal(entered, false);
});
