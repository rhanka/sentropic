import { describe, expect, it } from 'vitest';
import { createCommentRevision, createLifecycleEvent, createThreadStructureRevision, type LifecycleEventRecord } from '@sentropic/comments';
import { conformanceBody, conformanceProvenance, conformanceResource, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
import type { InjectedPgDriver } from '../src/storage/postgres/protocol.js';
import { commentsImportDataEffects } from '../src/comments/import-effects.js';
import { commentsHost } from './storage/comments-host.js';
import { pgEnabled } from './storage/pg-driver.js';

// Count calls through the actual driver, including the transaction policy and grant checks.
const countStatements = (driver: InjectedPgDriver) => {
  const transaction = driver.transaction.bind(driver);
  let statements = 0;
  driver.transaction = (options, run) => transaction(options, (session) => run({
    execute(statement) {
      statements++;
      return session.execute(statement);
    },
  }));
  return () => statements;
};

describe.skipIf(!pgEnabled)('SQL statements per comments listing page', () => {
  it.each(['threads', 'comments'] as const)('uses a bounded number for 1, 10 and 100 %s', async (kind) => {
    const { fixture, module, scope, grant, capacity, bound } = await commentsHost();
    try {
      const count = countStatements(fixture.options.driver);
      const resource = conformanceResource(scope, 'page-a');
      const creation = { kind: 'creation', aggregateVersion: 0 } as const;
      const thread = (threadId: string) => createThreadStructureRevision(null, {
        scope, threadId, trigger: 'initial-registration', primary: conformanceTarget(resource),
        annotationId: null, provenance: conformanceProvenance(),
      }, capacity);
      const first = thread('t1');
      const counts: number[] = [];
      await module.withContext(grant, async () => {
        if (kind === 'comments') await module.store.appendThreadStructureRevision(scope, 't1', first, creation);
        const records = Array.from({ length: 100 }, (_, i) => {
          const commentId = `c${i + 1}`;
          return kind === 'threads' ? thread(`t${i + 1}`) : createCommentRevision(null, {
            scope, commentId, threadId: 't1', parentCommentId: null, structureRevision: { id: 't1', hash: first.hash },
            annotationPin: null, body: conformanceBody(commentId), provenance: conformanceProvenance(),
          }, capacity);
        });
        // Seed through the real projections in small units outside the measured reads.
        let offset = 0;
        for (const i of [1, 10, 100]) {
          while (offset < i) {
            const end = Math.min(i, offset + 10);
            await bound.commitAtomic(commentsImportDataEffects(records.slice(offset, end)));
            offset = end;
          }
          const page = { limit: 100, cursor: null };
          const before = count();
          const result = kind === 'threads'
            ? await module.services.listByResource({ scope, resource, page })
            : await module.services.listThreadComments({ scope, threadId: 't1', page });
          counts.push(count() - before);
          expect(result?.records).toHaveLength(i);
          expect(result?.states).toHaveLength(i);
          expect(result?.nextCursor).toBeNull();
        }
      });
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts).toEqual([counts[0], counts[0], counts[0]]);
      expect(counts[0]).toBeLessThanOrEqual(20);
    } finally {
      await fixture.close();
    }
  });

  it('batches shared archive state even behind several personal events from another user', async () => {
    const { fixture, module, scope, grant, capacity, annotation } = await commentsHost();
    try {
      const count = countStatements(fixture.options.driver);
      const counts: number[] = [];
      await module.withContext(grant, async () => {
        for (let i = 1; i <= 10; i++) {
          const objectId = `pin-${i}`;
          const start = { kind: 'creation', aggregateVersion: 0 } as const;
          await module.store.appendAnnotationRevision(scope, objectId, annotation(objectId), start);
          const history: LifecycleEventRecord[] = [];
          for (let j = 0; j < (i === 1 ? 2 : 4); j++) {
            const event = createLifecycleEvent(history, {
              scope, objectKind: 'annotation', objectId, action: 'archive',
              archiveKind: j === 0 ? 'shared' : 'personal', actor: { principal: 'other-user' }, reason: null,
            }, capacity);
            const prior = history.at(-1);
            await module.store.appendLifecycleEvent(scope, 'annotation', objectId, event,
              prior ? { kind: 'revision', revisionHash: prior.hash } : start);
            history.push(event);
          }
          if (i !== 1 && i !== 10) continue;
          const before = count();
          const result = await module.services.listByResource({ scope, resource: conformanceResource(scope) });
          counts.push(count() - before);
          expect(result.records).toHaveLength(i);
          expect(result.states).toEqual(Array.from({ length: i }, () => ({ archived: true })));
          expect(JSON.stringify(result)).not.toContain('other-user');
        }
      });
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts[1]).toBe(counts[0]);
    } finally {
      await fixture.close();
    }
  });
});
