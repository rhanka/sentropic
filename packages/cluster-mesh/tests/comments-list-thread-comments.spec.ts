import { describe, expect, it } from 'vitest';
import { createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { pgEnabled } from './storage/pg-driver.js';
import { commentsHost } from './storage/comments-host.js';
import { createCanonicalCommentsRouter } from '../src/hono/comments-router.js';
import { conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
describe.skipIf(!pgEnabled)('comments comment chains of one thread', () => {
  it('lists the three comments of thread A and refuses without read', async () => {
    const h = await commentsHost();
    try {
      const ports = { store: h.module.store, capabilities: { check: async () => h.authority.allowed }, resolver: { resolve: async () => 'exact' as const }, decisions: { resolve: async () => null } };
      const router = createCanonicalCommentsRouter(ports, { capacity: h.capacity });
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = (id: string) => createThreadStructureRevision(null, { scope: h.scope, threadId: id, trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: conformanceProvenance() }, conformanceCapacity());
      const reply = (commentId: string, threadId: string, hash: string) => createCommentRevision(null, { scope: h.scope, threadId, commentId, parentCommentId: null, structureRevision: { id: threadId, hash }, annotationPin: null, body: conformanceBody('reply'), provenance: conformanceProvenance() }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        const a = thread('thread-a'); const b = thread('thread-b');
        await h.module.store.appendThreadStructureRevision(h.scope, 'thread-a', a, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendThreadStructureRevision(h.scope, 'thread-b', b, { kind: 'creation', aggregateVersion: 0 });
        for (const id of ['c1', 'c2', 'c3']) await h.module.store.appendCommentRevision(h.scope, id, reply(id, 'thread-a', a.hash), { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'd1', reply('d1', 'thread-b', b.hash), { kind: 'creation', aggregateVersion: 0 });
      });
      const get = (id: string) => h.module.withContext(h.grant, () => router.request(`/threads/${id}/comments`));
      const first = await get('thread-a');
      expect(first.status).toBe(200);
      const listed = await first.json();
      expect(listed.records).toHaveLength(3);
      expect(listed.records.every((record: { kind: string; threadId: string }) => record.kind === 'comment-revision' && record.threadId === 'thread-a')).toBe(true);
      expect((await (await get('thread-b')).json()).records).toHaveLength(1);
      expect((await get('thread-unknown')).status).toBe(404);
      h.authority.allowed = false;
      const denied = await get('thread-a');
      expect(denied.status).toBe(403);
      expect(JSON.stringify(await denied.json())).not.toContain('c1');
    } finally {
      await h.fixture.close();
    }
  });
});
