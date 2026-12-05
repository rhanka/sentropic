import { describe, expect, it } from 'vitest';
import { commandIdempotencyKey } from '@sentropic/comments';
import { createCanonicalCommentsRouter } from '../src/hono/comments-router.js';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import type { CommentsAuthorshipPort, CommentsAuthorshipRequest } from '../src/comments/index.js';
import { pgEnabled } from './storage/pg-driver.js';
import { createPgFixture } from './storage/pg-fixture.js';
import { grantFor } from './storage/authority-corpus.js';
import { conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
const host = async (authorship?: CommentsAuthorshipPort) => {
  const scope = conformanceScope(); const capacity = conformanceCapacity();
  const allow = { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const } };
  const services = { capacity, ...allow, clock: { now: () => 1717000000123 }, ...(authorship ? { authorship } : {}) };
  const fixture = await createPgFixture(await createCommentsPostgresRegistration({ services })); const root = await fixture.open();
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
  const lifecycle = async (who: keyof typeof principals, action: 'archive' | 'restore') => {
    const response = await call(who, '/threads/t1/lifecycle', { scope, objectKind: 'thread', objectId: 't1', action, archiveKind: action === 'archive' ? 'shared' : null, reason: null, decisionRef: '', idempotencyKey: commandIdempotencyKey(`${who}-${action}-${step++}`), expected: head ? { kind: 'revision', revisionHash: head } : { kind: 'creation', aggregateVersion: 0 } });
    if (response.status === 200) head = (await response.clone().json()).hash;
    return response.status;
  };
  const listed = async () => (await (await call('a', '/threads/by-resource?namespace=conformance&kind=document&id=page-a')).json()) as { records: { threadId: string }[]; states: { archived: boolean }[] };
  return { fixture, lifecycle, listed };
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
