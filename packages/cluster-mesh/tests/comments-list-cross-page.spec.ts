import { describe, expect, it } from 'vitest';
import { createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import type { ResourceRef } from '@sentropic/comments';
import { pgEnabled } from './storage/pg-driver.js';
import { createPgFixture } from './storage/pg-fixture.js';
import { grantFor } from './storage/authority-corpus.js';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import { createCanonicalCommentsRouter } from '../src/hono/comments-router.js';
import { conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
describe.skipIf(!pgEnabled)('comments cross-page denial inside one owner scope', () => {
  it('holds read on page A and not page B: A lists, B is denied', async () => {
    // Authority lives at the storage registration (the listing routes call the
    // service directly and skip the HTTP-layer double-check), so the
    // differentiated stub is injected there — the same place CPa pins ports.
    const capacity = conformanceCapacity(); const scope = conformanceScope();
    const readable = new Set([conformanceResource(scope, 'page-a').id]);
    const check = async (_principal: string, _capability: unknown, targets: readonly ResourceRef[]) => targets.every((target) => readable.has(target.id));
    const registration = await createCommentsPostgresRegistration({ services: { capacity, capabilities: { check }, resolver: { resolve: async () => 'exact' as const }, clock: { now: () => 1717000000123 } } });
    const fixture = await createPgFixture(registration);
    try {
      const root = await fixture.open();
      const grant = grantFor({ scope, operations: ['read', 'write', 'maintain'] }); await root.bindNew(grant);
      const module = createCommentsModule({ storage: root.adapter(), capacity });
      const ports = { store: module.store, capabilities: { check }, resolver: { resolve: async () => 'exact' as const }, decisions: { resolve: async () => null } };
      const router = createCanonicalCommentsRouter(ports, { capacity });
      const pageA = conformanceResource(scope, 'page-a');
      const pageB = conformanceResource(scope, 'page-b');
      const thread = (id: string, resource: typeof pageA) => createThreadStructureRevision(null, { scope, threadId: id, trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: conformanceProvenance() }, capacity);
      const reply = (commentId: string, threadId: string, hash: string) => createCommentRevision(null, { scope, threadId, commentId, parentCommentId: null, structureRevision: { id: threadId, hash }, annotationPin: null, body: conformanceBody('reply'), provenance: conformanceProvenance() }, capacity);
      await module.withContext(grant, async () => {
        const a = thread('thread-a', pageA); const b = thread('thread-b', pageB);
        await module.store.appendThreadStructureRevision(scope, 'thread-a', a, { kind: 'creation', aggregateVersion: 0 });
        await module.store.appendThreadStructureRevision(scope, 'thread-b', b, { kind: 'creation', aggregateVersion: 0 });
        await module.store.appendCommentRevision(scope, 'c1', reply('c1', 'thread-a', a.hash), { kind: 'creation', aggregateVersion: 0 });
        await module.store.appendCommentRevision(scope, 'd1', reply('d1', 'thread-b', b.hash), { kind: 'creation', aggregateVersion: 0 });
      });
      const get = (path: string) => module.withContext(grant, () => router.request(path));
      const listedA = await get('/threads/by-resource?namespace=conformance&kind=document&id=page-a');
      expect(listedA.status).toBe(200);
      expect((await listedA.json()).records).toHaveLength(1);
      const denied = await get('/threads/by-resource?namespace=conformance&kind=document&id=page-b');
      expect(denied.status).toBe(403);
      expect(JSON.stringify(await denied.json())).not.toContain('thread-b');
      const commentsA = await get('/threads/thread-a/comments');
      expect(commentsA.status).toBe(200);
      expect((await commentsA.json()).records).toHaveLength(1);
      const commentsDenied = await get('/threads/thread-b/comments');
      expect(commentsDenied.status).toBe(403);
      expect(JSON.stringify(await commentsDenied.json())).not.toContain('d1');
      expect((await get('/threads/thread-unknown/comments')).status).toBe(404);
    } finally { await fixture.close(); }
  });
});
