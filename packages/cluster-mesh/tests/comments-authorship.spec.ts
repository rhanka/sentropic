import { describe, expect, it } from 'vitest';
import { commandIdempotencyKey } from '@sentropic/comments';
import { createCanonicalCommentsRouter } from '../src/hono/comments-router.js';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import type { CommentsAuthorshipPort, CommentsAuthorshipRequest } from '../src/comments/index.js';
import { pgEnabled } from './storage/pg-driver.js';
import { createPgFixture } from './storage/pg-fixture.js';
import { grantFor } from './storage/authority-corpus.js';
import { conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
const host = async (authorship?: CommentsAuthorshipPort, capabilities: { check: (principal: string) => Promise<boolean> } = { check: async () => true }) => {
  const scope = conformanceScope(); const capacity = conformanceCapacity();
  const allow = { capabilities: { check: async (principal: string) => capabilities.check(principal) }, resolver: { resolve: async () => 'exact' as const } };
  const services = { capacity, ...allow, clock: { now: () => 1717000000123 }, ...(authorship ? { authorship } : {}) };
  const fixture = await createPgFixture({ ...(await createCommentsPostgresRegistration({ services })), budgets: { flushMs: 60000, statementMs: 20000, idleMs: 20000 } }); const root = await fixture.open();
  const principals = { a: 'author-a', b: 'reader-b', m: 'moderator-m' } as const;
  const grants = Object.fromEntries(Object.entries(principals).map(([key, principalId]) => [key, grantFor({ scope, token: `token-${key}`, principalId, operations: ['read', 'write'] })])) as Record<keyof typeof principals, ReturnType<typeof grantFor>>;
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
  const lifecycle = async (who: keyof typeof principals, action: 'archive' | 'restore', archiveKind: 'shared' | 'personal' = 'shared') =>
    lifecycleAs(who, lifecycleBody(action, action === 'archive' ? archiveKind : null, commandIdempotencyKey(`${who}-${action}-${step++}`)));
  const listed = async () => (await (await call('a', '/threads/by-resource?namespace=conformance&kind=document&id=page-a')).json()) as { records: { threadId: string }[]; states: { archived: boolean }[] };
  return { fixture, call, lifecycle, lifecycleBody, lifecycleAs, listed };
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
      const shared = await h.call('a', '/threads/t1/lifecycle', h.lifecycleBody('archive', 'shared', commandIdempotencyKey('a-shared-ca3c')));
      expect({ status: shared.status, body: await shared.clone().json() }).toMatchObject({ status: 200 });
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
});
