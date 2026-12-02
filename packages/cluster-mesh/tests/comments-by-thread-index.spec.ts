import { describe, expect, it } from 'vitest';
import { createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { createPgFixture } from './storage/pg-fixture.js';
import { pgEnabled } from './storage/pg-driver.js';
import { grantFor } from './storage/authority-corpus.js';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import { conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
describe.skipIf(!pgEnabled)('by-thread predicate index', () => {
  it('backs links->>threadId within scope with an index the plan uses', async () => {
    const registration = await createCommentsPostgresRegistration(); const fixture = await createPgFixture(registration);
    try {
      const root = await fixture.open(); const scope = conformanceScope();
      const grant = grantFor({ scope, operations: ['read', 'write', 'maintain'] }); const bound = await root.bindNew(grant);
      const module = createCommentsModule({ storage: root.adapter(), capacity: conformanceCapacity() });
      const resource = conformanceResource(scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope, threadId: 'thread-a', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: conformanceProvenance() }, conformanceCapacity());
      await module.withContext(grant, async () => {
        await module.store.appendThreadStructureRevision(scope, 'thread-a', thread, { kind: 'creation', aggregateVersion: 0 });
        await module.store.appendCommentRevision(scope, 'c1', createCommentRevision(null, { scope, threadId: 'thread-a', commentId: 'c1', parentCommentId: null, structureRevision: { id: 'thread-a', hash: thread.hash }, annotationPin: null, body: conformanceBody('reply'), provenance: conformanceProvenance() }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
      });
      await fixture.tx.run(true, async (session) => {
        const indexes = await session.execute({ text: `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'comments_headers'`, values: [fixture.name] });
        const byThread = indexes.rows.filter((row) => String(row.indexdef).includes(`'threadId'`));
        expect(byThread).toHaveLength(1);
        expect(String(byThread[0]?.indexdef)).toContain('scope_key');
        expect(String(byThread[0]?.indexdef)).toContain(`links ->> 'threadId'`);
      });
      const found = await bound.query('by-thread', { threadId: 'thread-a' }, { limit: 100, cursor: null });
      expect(found.records).toHaveLength(1);
    } finally { await fixture.close(); }
  });
});
