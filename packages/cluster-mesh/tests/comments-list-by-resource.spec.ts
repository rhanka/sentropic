import { describe, expect, it } from 'vitest';
import { createThreadStructureRevision } from '@sentropic/comments';
import { pgEnabled } from './storage/pg-driver.js';
import { commentsHost } from './storage/comments-host.js';
import { createCanonicalCommentsRouter } from '../src/hono/comments-router.js';
import { conformanceCapacity, conformanceProvenance, conformanceResource, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
describe.skipIf(!pgEnabled)('comments threads and annotations of one target', () => {
  it('lists the two threads of the first target and refuses without read', async () => {
    const h = await commentsHost();
    try {
      const ports = { store: h.module.store, capabilities: { check: async () => h.authority.allowed }, resolver: { resolve: async () => 'exact' as const }, decisions: { resolve: async () => null } };
      const router = createCanonicalCommentsRouter(ports, { capacity: h.capacity });
      const targetA = conformanceResource(h.scope, 'page-a');
      const thread = (id: string, resource: typeof targetA) => createThreadStructureRevision(null, { scope: h.scope, threadId: id, trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: conformanceProvenance() }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        const rows = [['t1', targetA], ['t2', targetA], ['t3', conformanceResource(h.scope, 'page-b')]] as const;
        for (const [id, resource] of rows)
          await h.module.store.appendThreadStructureRevision(h.scope, id, thread(id, resource), { kind: 'creation', aggregateVersion: 0 });
      });
      const get = (id: string) => h.module.withContext(h.grant, () => router.request(`/threads/by-resource?namespace=conformance&kind=document&id=${id}`));
      const first = await get('page-a');
      expect(first.status).toBe(200);
      const listed = await first.json();
      expect(listed.records).toHaveLength(2);
      expect(listed.records.every((record: { kind: string }) => record.kind === 'thread-structure-revision')).toBe(true);
      expect((await (await get('page-b')).json()).records).toHaveLength(1);
      h.authority.allowed = false;
      const denied = await get('page-a');
      expect(denied.status).toBe(403);
      expect(JSON.stringify(await denied.json())).not.toContain('t1');
    } finally {
      await h.fixture.close();
    }
  });
});
