import { describe, expect, it } from 'vitest';
import { commandIdempotencyKey, createAnnotationRevision, createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import type { ResourceRef } from '@sentropic/comments';
import { createCommentsModule, createCommentsPostgresRegistration } from '../src/comments/index.js';
import { conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceScope, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
import { grantFor } from './storage/authority-corpus.js';
import { pgEnabled } from './storage/pg-driver.js';
import { createPgFixture } from './storage/pg-fixture.js';

const scope = conformanceScope();
const resource = conformanceResource(scope, 'page-a');
const other = conformanceResource(scope, 'page-b');
const capacity = conformanceCapacity();
const creation = { kind: 'creation', aggregateVersion: 0 } as const;
const run = async (
  check: (targets: readonly ResourceRef[]) => Promise<boolean>,
  test: (module: ReturnType<typeof createCommentsModule>) => Promise<void>,
) => {
  const services = {
    capacity, clock: { now: () => 1717000000123 },
    capabilities: { check: async (_: string, capability: string, targets: readonly ResourceRef[]) =>
      capability !== 'read' || check(targets) },
    resolver: { resolve: async () => 'exact' as const },
  };
  const fixture = await createPgFixture(await createCommentsPostgresRegistration({ services }));
  try {
    const root = await fixture.open();
    const grant = grantFor({ scope });
    await root.bindNew(grant);
    const module = createCommentsModule({ storage: root.adapter(), capacity });
    await module.withContext(grant, () => test(module));
  } finally {
    await fixture.close();
  }
};

const thread = (threadId: string) => createThreadStructureRevision(null, {
  scope, threadId, trigger: 'initial-registration', primary: conformanceTarget(resource),
  annotationId: null, provenance: conformanceProvenance(),
}, capacity);

const change = (objectId: string, archiveKind: 'shared' | 'personal' | null, previous?: string) => ({
  scope, objectKind: 'thread' as const, objectId, action: archiveKind ? 'archive' as const : 'restore' as const,
  archiveKind, reason: archiveKind === 'personal' ? 'private reason' : null, decisionRef: '',
  idempotencyKey: commandIdempotencyKey([objectId, archiveKind, previous].join('-')),
  expected: previous ? { kind: 'revision' as const, revisionHash: previous } : creation,
});

describe.skipIf(!pgEnabled)('comments listing consistency', () => {
  it('keeps closed threads and replies, ignores personal archives and shows a shared restore', async () => {
    await run(async () => true, async ({ store, services }) => {
      const a = thread('a');
      const b = thread('b');
      await store.appendThreadStructureRevision(scope, 'a', a, creation);
      await store.appendThreadStructureRevision(scope, 'b', b, creation);
      const reply = createCommentRevision(null, {
        scope, commentId: 'c', threadId: 'a', parentCommentId: null, structureRevision: { id: 'a', hash: a.hash },
        annotationPin: null, body: conformanceBody('still visible'), provenance: conformanceProvenance(),
      }, capacity);
      await store.appendCommentRevision(scope, 'c', reply, creation);
      const closed = await services.lifecycle(change('a', 'shared'));
      const personal = await services.lifecycle(change('a', 'personal', closed.hash));
      const last = await services.lifecycle(change('a', 'personal', personal.hash));
      await services.lifecycle(change('b', 'personal'));
      const list = () => services.listByResource({ scope, resource });
      const result = await list();
      expect(result.records).toHaveLength(2);
      expect(result.states).toEqual(result.records.map((r) => ({ archived: r.hash === a.hash })));
      expect(JSON.stringify(result)).not.toContain('private reason');
      expect((await services.listThreadComments({ scope, threadId: 'a' }))?.records).toEqual([reply]);
      const restored = await services.lifecycle(change('a', null, last.hash));
      await services.lifecycle(change('a', 'personal', restored.hash));
      expect((await list()).states).toEqual([{ archived: false }, { archived: false }]);
    });
  });

  it('keeps denied slots in pagination and rechecks every target before returning', async () => {
    let secondaryReads = 0;
    let allowOnce = false;
    await run(async (targets) => {
      if (!targets.some((t) => t.id === other.id)) return true;
      return allowOnce && ++secondaryReads === 1;
    }, async ({ store, services }) => {
      const annotation = createAnnotationRevision(null, {
        scope, annotationId: 'restricted', primary: conformanceTarget(resource), secondary: [conformanceTarget(other)],
        visualAnchors: [], body: conformanceBody('restricted'), provenance: conformanceProvenance(),
      }, capacity);
      await store.appendAnnotationRevision(scope, 'restricted', annotation, creation);
      for (const id of ['b', 'a']) await store.appendThreadStructureRevision(scope, id, thread(id), creation);
      const all = await services.listByResource({ scope, resource });
      expect(all.records).toHaveLength(2);
      expect(JSON.stringify(all)).not.toContain('restricted');
      let cursor: string | null = null;
      const rows = [];
      for (let i = 0; i < 3; i++) {
        const page = await services.listByResource({ scope, resource, page: { cursor, limit: 1 } });
        expect(page.states).toHaveLength(page.records.length);
        rows.push(...page.records);
        cursor = page.nextCursor;
        expect(cursor === null).toBe(i === 2);
      }
      expect(rows).toEqual(all.records);
      allowOnce = true;
      await expect(services.listByResource({ scope, resource })).rejects.toMatchObject({ code: 'denied' });
      expect(secondaryReads).toBe(2);
    });
  });

  it('observes a concurrent closure only on the next read', async () => {
    let write: (() => Promise<void>) | undefined;
    await run(async () => {
      const pending = write;
      write = undefined;
      await pending?.();
      return true;
    }, async ({ store, services }) => {
      const a = thread('a');
      await store.appendThreadStructureRevision(scope, 'a', a, creation);
      // Resource authorization runs after the reader captures its root. Commit on a second session here.
      write = async () => { await services.lifecycle(change('a', 'shared')); };
      const list = () => services.listByResource({ scope, resource });
      expect(await list()).toEqual({ records: [a], states: [{ archived: false }], nextCursor: null });
      expect(write).toBeUndefined();
      expect(await list()).toEqual({ records: [a], states: [{ archived: true }], nextCursor: null });
    });
  });
});
