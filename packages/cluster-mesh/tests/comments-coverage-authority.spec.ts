import { describe, expect, it } from 'vitest';
import { createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import { commentsImportDataEffects } from '../src/comments/import-effects.js';
import {
  conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget,
} from '../assets/storage/comments/oracle/conformance.mjs';
import { grantFor } from './storage/authority-corpus.js';
import { pgEnabled } from './storage/pg-driver.js';
import { createPgFixture } from './storage/pg-fixture.js';

describe.skipIf(!pgEnabled)('bulk listing authority revalidation', () => {
  it('withholds a revoked child on the final pass and rejects revocation at ambient completion', async () => {
    const scope = conformanceScope();
    const capacity = conformanceCapacity();
    const original = conformanceResource(scope, 'original');
    const resource = conformanceResource(scope, 'rebound');
    let originalChecks = 0;
    let denyAfterInitialCheck = false;
    let resourceResolved = true;
    const fixture = await createPgFixture(await createCommentsPostgresRegistration({ services: {
      capacity, clock: { now: () => 1717000000123 },
      capabilities: { check: async (_principal, capability, targets) => {
        if (capability !== 'read' || !targets.some((target) => target.id === original.id)) return true;
        return ++originalChecks === 1 || !denyAfterInitialCheck;
      } },
      resolver: { resolve: async (_principal, target) =>
        target.id !== original.id || resourceResolved ? 'exact' : 'unavailable' },
    } }));
    try {
      const storage = await fixture.open();
      const grant = grantFor({ scope, operations: ['read', 'write', 'maintain'] });
      const bound = await storage.bindNew(grant);
      const module = createCommentsModule({ storage: storage.adapter(), capacity });
      const threadId = 'rebound-thread';
      const thread = createThreadStructureRevision(null, {
        scope, threadId, trigger: 'initial-registration', primary: conformanceTarget(original),
        annotationId: null, provenance: conformanceProvenance(),
      }, capacity);
      const comment = createCommentRevision(null, {
        scope, threadId, commentId: 'original-comment', parentCommentId: null,
        structureRevision: { id: threadId, hash: thread.hash }, annotationPin: null,
        body: conformanceBody('original comment'), provenance: conformanceProvenance(),
      }, capacity);
      const rebound = createThreadStructureRevision(thread, {
        scope, threadId, trigger: 'resource-rebinding', primary: conformanceTarget(resource),
        annotationId: null, provenance: conformanceProvenance(),
      }, capacity);
      await bound.commitAtomic(commentsImportDataEffects([thread, comment]));
      await bound.commitAtomic(commentsImportDataEffects([rebound]));
      await module.withContext(grant, async () => {
        const read = () => module.services.bulkListing({ scope, resource, page: { limit: 8, cursor: null } });
        originalChecks = 0;
        denyAfterInitialCheck = true;
        const withheld = await read();
        expect(withheld.records).toEqual([rebound]);
        expect(withheld.threads).toEqual([{ threadId, comments: null, lifecycle: { records: [], nextCursor: null } }]);
        expect(originalChecks).toBe(2);

        denyAfterInitialCheck = false;
        await expect(module.store.transaction().run(async () => {
          const page = await read();
          expect(page.threads[0]?.comments?.records).toEqual([comment]);
          resourceResolved = false;
          return page;
        })).rejects.toMatchObject({ code: 'denied', message: 'Comments resource is unavailable' });
      });
    } finally {
      await fixture.close();
    }
  });
});
