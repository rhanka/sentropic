import { describe, expect, it } from 'vitest';
import { commandIdempotencyKey, createCommentRevision, createLifecycleEvent } from '@sentropic/comments';
import type { LifecycleEventRecord } from '@sentropic/comments';
import { createCanonicalCommentsRouter } from '../src/hono/comments-router.js';
import { PERSONAL_ARCHIVE_WALK_LIMIT } from '../src/comments/lifecycle-io.js';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import type { CommentsAuthorshipPort, CommentsAuthorshipRequest } from '../src/comments/index.js';
import { pgEnabled } from './storage/pg-driver.js';
import { createPgFixture } from './storage/pg-fixture.js';
import { grantFor } from './storage/authority-corpus.js';
import { conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
const host = async (authorship?: CommentsAuthorshipPort, operations: string[] = ['read', 'write']) => {
  const scope = conformanceScope(); const capacity = conformanceCapacity();
  const allow = { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const } };
  const services = { capacity, ...allow, clock: { now: () => 1717000000123 }, ...(authorship ? { authorship } : {}) };
  const fixture = await createPgFixture({ ...(await createCommentsPostgresRegistration({ services })), budgets: { flushMs: 60000, statementMs: 20000, idleMs: 20000 } }); const root = await fixture.open();
  const principals = { a: 'author-a', b: 'reader-b', m: 'moderator-m' } as const;
  const grants = Object.fromEntries(Object.entries(principals).map(([key, principalId]) => [key, grantFor({ scope, token: `token-${key}`, principalId, operations })])) as Record<keyof typeof principals, ReturnType<typeof grantFor>>;
  const bound = await root.bindNew(grants.a);
  for (const grant of Object.values(grants)) await root.bindNew(grant);
  const module = createCommentsModule({ storage: root.adapter(), capacity });
  const router = createCanonicalCommentsRouter({ store: module.store, ...allow, decisions: { resolve: async () => null } }, { capacity });
  const call = (who: keyof typeof principals, path: string, body?: unknown) => module.withContext(grants[who], () => router.request(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const { registration: _registration, ...provenance } = conformanceProvenance();
  const created = await call('a', '/threads', { scope, content: { threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(conformanceResource(scope, 'page-a')), annotationId: null, provenance }, expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: commandIdempotencyKey('create-t1'), decisionRef: '' });
  expect(created.status).toBe(200);
  let head: string | null = null; let step = 0;
  const lifecycleBody = (action: 'archive' | 'restore' | 'tombstone', archiveKind: 'shared' | 'personal' | null, idempotencyKey: string) => ({ scope, objectKind: 'thread', objectId: 't1', action, archiveKind, reason: null, decisionRef: '', idempotencyKey, expected: head ? { kind: 'revision', revisionHash: head } : { kind: 'creation', aggregateVersion: 0 } });
  const lifecycleAs = async (who: keyof typeof principals, body: Record<string, unknown>) => {
    const response = await call(who, '/threads/t1/lifecycle', body);
    if (response.status === 200) head = (await response.clone().json()).hash;
    return response.status;
  };
  const lifecycle = async (who: keyof typeof principals, action: 'archive' | 'restore' | 'tombstone', archiveKind: 'shared' | 'personal' = 'shared') =>
    lifecycleAs(who, lifecycleBody(action, action === 'archive' ? archiveKind : null, commandIdempotencyKey(`${who}-${action}-${step++}`)));
  const listed = async () => (await (await call('a', '/threads/by-resource?namespace=conformance&kind=document&id=page-a')).json()) as { records: { threadId: string }[]; states: { archived: boolean }[] };
  return { fixture, root, bound, module, grants, scope, capacity, call, lifecycle, lifecycleBody, lifecycleAs, listed };
};
type AuthorshipHost = Awaited<ReturnType<typeof host>>;
// Appends consecutive personal archive events directly, as an imported or
// pre-CA3c chain could hold them, bypassing the same-kind archive guard.
const appendPersonalArchives = async (h: AuthorshipHost, count: number) => {
  let previous: LifecycleEventRecord | null = null;
  for (let index = 0; index < count; index += 1) {
    const record = createLifecycleEvent(previous ? [previous] : [], { scope: h.scope, objectKind: 'thread', objectId: 't1', action: 'archive', archiveKind: 'personal', reason: null, actor: { principal: 'author-a' } }, h.capacity);
    await h.module.withContext(h.grants.a, () => h.module.store.appendLifecycleEvent(h.scope, 'thread', 't1', record, previous ? { kind: 'revision', revisionHash: previous.hash } : { kind: 'creation', aggregateVersion: 0 }));
    previous = record;
  }
};
describe.skipIf(!pgEnabled)('comments lifecycle authorship (CA3b)', () => {
  it('lets the author and the page moderator close and reopen a thread, never another holder', async () => {
    const seen: CommentsAuthorshipRequest[] = [];
    const h = await host({ check: async (request) => { seen.push(request); return request.principal === request.author || request.principal === 'moderator-m'; } });
    try {
      expect(await h.lifecycle('b', 'archive')).toBe(403);
      expect(seen[0]).toMatchObject({ principal: 'reader-b', author: 'author-a', objectKind: 'thread', objectId: 't1', action: 'archive', archiveKind: 'shared' });
      expect((await h.listed()).states).toEqual([{ archived: false }]);
      expect(await h.lifecycle('a', 'archive')).toBe(200);
      expect(await h.listed()).toMatchObject({ records: [{ threadId: 't1' }], states: [{ archived: true }] });
      expect(await h.lifecycle('b', 'restore')).toBe(403);
      expect(await h.lifecycle('a', 'restore')).toBe(200);
      expect((await h.listed()).states).toEqual([{ archived: false }]);
      expect(await h.lifecycle('m', 'archive')).toBe(200);
      expect((await h.listed()).states).toEqual([{ archived: true }]);
      expect(await h.lifecycle('m', 'restore')).toBe(200);
      expect((await h.listed()).states).toEqual([{ archived: false }]);
    } finally { await h.fixture.close(); }
  });
  it('keeps lifecycle commands unchanged without the authorship port', async () => {
    const h = await host();
    try {
      expect(await h.lifecycle('b', 'archive')).toBe(200);
      expect((await h.listed()).states).toEqual([{ archived: true }]);
    } finally { await h.fixture.close(); }
  });
});
describe.skipIf(!pgEnabled)('comments lifecycle authorship follow-ups (CA3c)', () => {
  it('refuses a cross-actor replay of a committed lifecycle body', async () => {
    const h = await host({ check: async (request) => request.principal === request.author });
    try {
      const body = h.lifecycleBody('archive', 'shared', commandIdempotencyKey('ca3c-replay-archive'));
      expect(await h.lifecycleAs('a', body)).toBe(200);
      expect(await h.lifecycleAs('b', body)).toBe(403);
    } finally { await h.fixture.close(); }
  });
  it('passes the head archive kind and its actor to restore', async () => {
    const seen: CommentsAuthorshipRequest[] = [];
    const h = await host({ check: async (request) => {
      seen.push(request);
      if (request.principal === 'author-a') return true;
      // A host policy allowing personal-only restore: it must refuse to undo a shared archive.
      return request.archiveKind === 'personal';
    } });
    try {
      expect(await h.lifecycle('b', 'archive', 'personal')).toBe(200);
      expect(await h.lifecycle('b', 'restore')).toBe(200);
      const shared = await h.lifecycleAs('a', h.lifecycleBody('archive', 'shared', commandIdempotencyKey('a-shared-ca3c')));
      expect(shared).toBe(200);
      expect(await h.lifecycle('b', 'restore')).toBe(403);
      // The port is consulted once per check and once per revalidation: compare the distinct sequence.
      const undos = seen.filter((request) => request.action === 'restore').map(({ action, archiveKind, archivedBy }) => JSON.stringify({ action, archiveKind, archivedBy }));
      expect([...new Set(undos)]).toEqual([
        JSON.stringify({ action: 'restore', archiveKind: 'personal', archivedBy: 'reader-b' }),
        JSON.stringify({ action: 'restore', archiveKind: 'shared', archivedBy: 'author-a' }),
      ]);
    } finally { await h.fixture.close(); }
  });
  it('bounds the listed state walk by refusing a repeated same-kind archive', async () => {
    const h = await host({ check: async () => true });
    try {
      expect(await h.lifecycle('a', 'archive', 'personal')).toBe(200);
      // A second identical archive adds nothing a listing could read: the stack
      // is refused so the walk keeps one event per real transition.
      expect(await h.lifecycle('a', 'archive', 'personal')).toBe(403);
      expect((await h.listed()).states).toEqual([{ archived: false }]);
      // Another kind is a real transition and a shared archive still shows.
      expect(await h.lifecycle('a', 'archive', 'shared')).toBe(200);
      expect((await h.listed()).states).toEqual([{ archived: true }]);
    } finally { await h.fixture.close(); }
  });
  it('asks authorship for a tombstone and for a comment authored by someone else', async () => {
    const seen: CommentsAuthorshipRequest[] = [];
    // The comment carries its own first registrant, which the mock holds separately
    // from the thread's: a mock checking one fixed principal could not tell them apart.
    const h = await host({ check: async (request) => { seen.push(request); return request.principal === request.author; } });
    try {
      expect(await h.lifecycle('b', 'tombstone')).toBe(403);
      expect(seen.at(-1)).toMatchObject({ principal: 'reader-b', author: 'author-a', objectKind: 'thread', objectId: 't1', action: 'tombstone', archiveKind: null });
      // A comment carries its own chain: its lifecycle is answered by whoever registered it.
      const thread = (await h.listed()).records[0] as { hash: string };
      const reply = createCommentRevision(null, { scope: h.grants.a.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('reply'), provenance: conformanceProvenance() }, conformanceCapacity());
      await h.module.withContext(h.grants.a, () => h.module.store.appendCommentRevision(h.grants.a.scope, 'c1', reply, { kind: 'creation', aggregateVersion: 0 }));
      const comment = (who: 'a' | 'b', key: string) => h.call(who, '/c1/lifecycle', { scope: h.grants.a.scope, objectKind: 'comment', objectId: 'c1', action: 'archive', archiveKind: 'shared', reason: null, decisionRef: '', idempotencyKey: commandIdempotencyKey(key), expected: { kind: 'creation', aggregateVersion: 0 } });
      expect((await comment('b', 'b-comment')).status).toBe(403);
      // The author is the comment's own registrant, not the thread's.
      expect(seen.at(-1)).toMatchObject({ principal: 'reader-b', author: 'author-1', objectKind: 'comment', objectId: 'c1', action: 'archive', archiveKind: 'shared' });
      expect((await comment('a', 'a-comment')).status).toBe(403);
      expect(seen.at(-1)).toMatchObject({ principal: 'author-a', author: 'author-1', objectKind: 'comment', objectId: 'c1', action: 'archive' });
    } finally { await h.fixture.close(); }
  });
  it('refuses a restore that would reopen a shared archive beneath a personal one', async () => {
    const h = await host({ check: async (request) => {
      if (request.principal === 'author-a') return true;
      // A host policy allowing personal-only archive/restore for other holders.
      return request.archiveKind === 'personal';
    } });
    try {
      expect(await h.lifecycle('a', 'archive', 'shared')).toBe(200);
      expect(await h.lifecycle('b', 'archive', 'personal')).toBe(200);
      // The personal archive sits on top of the shared one: restoring it would
      // reopen the shared listing, so the port must see the shared archive beneath.
      expect(await h.lifecycle('b', 'restore')).toBe(403);
      expect((await h.listed()).states).toEqual([{ archived: true }]);
    } finally { await h.fixture.close(); }
  });
  it('fails the listed state closed when the personal archive walk exceeds its bound', async () => {
    const h = await host();
    try {
      // A pre-CA3c or imported chain can stack more consecutive personal archives than the API allows.
      await appendPersonalArchives(h, PERSONAL_ARCHIVE_WALK_LIMIT + 1);
      expect((await h.listed()).states).toEqual([{ archived: true }]);
    } finally { await h.fixture.close(); }
  });
  it('reads a personal archive chain within the walk bound as not archived', async () => {
    const h = await host();
    try {
      await appendPersonalArchives(h, PERSONAL_ARCHIVE_WALK_LIMIT);
      expect((await h.listed()).states).toEqual([{ archived: false }]);
    } finally { await h.fixture.close(); }
  });
  it('refuses a cross-actor replay of a committed tombstone but answers its author', async () => {
    const h = await host({ check: async (request) => request.principal === request.author });
    try {
      const body = h.lifecycleBody('tombstone', null, commandIdempotencyKey('ca3c-tombstone-replay'));
      expect(await h.lifecycleAs('a', body)).toBe(200);
      expect(await h.lifecycleAs('b', body)).toBe(403);
      // The committing actor still gets its stored result past its own tombstone barrier.
      expect(await h.lifecycleAs('a', body)).toBe(200);
    } finally { await h.fixture.close(); }
  });
  it('answers a replay of a purged tombstone as denied instead of a transport failure', async () => {
    const h = await host(undefined, ['read', 'write', 'maintain']);
    try {
      await h.bound.configureLifecycle('required');
      const body = h.lifecycleBody('tombstone', null, commandIdempotencyKey('ca3c-purged-tombstone'));
      const first = await h.call('a', '/threads/t1/lifecycle', body);
      expect(first.status).toBe(200);
      const result = (await first.json()) as { intentId: string | null };
      expect(result.intentId).toBeTypeOf('string');
      expect(await h.module.withContext(h.grants.a, () => h.module.services.completePurge(result.intentId!))).toMatchObject({ state: 'complete' });
      // The committed tombstone payload is erased with the purge: the replay is
      // unavailable and must answer denied (403), not a transport 503.
      expect(await h.lifecycleAs('a', body)).toBe(403);
      expect(await h.lifecycleAs('b', body)).toBe(403);
    } finally { await h.fixture.close(); }
  });
});
