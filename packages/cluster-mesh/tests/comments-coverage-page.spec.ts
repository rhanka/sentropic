import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCommentRevision, createLifecycleEvent, createThreadStructureRevision } from '@sentropic/comments';
import { commentsImportDataEffects } from '../src/comments/import-effects.js';
import { conformanceBody, conformanceProvenance, conformanceResource, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
import { coverageDepths, explainCoverage, fromCoverageCaller, watchCoveragePage } from './storage/comments-coverage-probe.js';
import { commentsHost } from './storage/comments-host.js';
import { pgEnabled } from './storage/pg-driver.js';

describe.skipIf(!pgEnabled)('PostgreSQL coverage work per Pages bulk read', () => {
  let host: Awaited<ReturnType<typeof commentsHost>>;
  beforeAll(async () => { host = await commentsHost(); });
  afterAll(async () => { await host?.fixture.close(); });

  for (let start = 0; start < 120; start += 30) {
    beforeAll(async () => {
      const { bound, capacity, scope } = host;
      const resource = conformanceResource(scope, 'coverage-page');
      for (let offset = start; offset < start + 30; offset += 5) {
        const groups = Array.from({ length: 5 }, (_, i) => {
          const threadId = `thread-${offset + i}`;
          const thread = createThreadStructureRevision(null, {
            scope, threadId, trigger: 'initial-registration', primary: conformanceTarget(resource),
            annotationId: null, provenance: conformanceProvenance(),
          }, capacity);
          const originalId = `${threadId}-0`;
          const comments = Array.from({ length: 4 }, (_, j) => ({
            scope, commentId: `${threadId}-${j}`, threadId, parentCommentId: j === 0 ? null : originalId,
            structureRevision: { id: threadId, hash: thread.hash }, annotationPin: null,
            body: conformanceBody(`comment ${j}`), provenance: conformanceProvenance(),
          }));
          const revisions = comments.map((input) => createCommentRevision(null, input, capacity));
          const edit = createCommentRevision(revisions[1]!, {
            ...comments[1]!, body: conformanceBody('edited reply'),
          }, capacity);
          return { records: [thread, ...revisions], edit };
        });
        await bound.commitAtomic(commentsImportDataEffects(groups.flatMap(({ records }) => records)));
        await bound.commitAtomic(commentsImportDataEffects(groups.map(({ edit }) => edit)));
      }
    });
  }

  it('compares the same resource and thread reads with the original coverage SQL', async () => {
    const { fixture, scope, grant, module } = host;
    const resource = conformanceResource(scope, 'coverage-page');
    let resourceCursor: string | null = null;
    // Match the Pages bulk endpoint's listing limit, child limits and waves of three.
    const read = () => module.withContext(grant, async () => {
      const listing = await fromCoverageCaller('resource', () => module.services.listByResource({ scope, resource, page: { limit: 24, cursor: resourceCursor } }));
      const ids = listing.records.flatMap((r) => r.kind === 'thread-structure-revision' ? [r.threadId] : []);
      const threads = [];
      for (let i = 0; i < ids.length; i += 3) {
        threads.push(...await Promise.all(ids.slice(i, i + 3).map(async (threadId) => {
          const comments = await fromCoverageCaller('thread comments', () => module.services.listThreadComments({ scope, threadId, page: { limit: 8, cursor: null } }));
          await fromCoverageCaller('thread targets', () => module.services.targets({ scope, selection: { kind: 'thread-structure-revisions', threadId }, capability: 'read' }));
          const lifecycle = await fromCoverageCaller('thread lifecycle', () => module.services.read({ scope,
            selection: { kind: 'lifecycle-events', objectKind: 'thread', objectId: threadId },
            page: { limit: 16, cursor: null },
          }));
          return { threadId, comments, lifecycle: lifecycle ?? { records: [], nextCursor: null } };
        })));
      }
      return { listing, threads };
    });

    const measure = watchCoveragePage(fixture.options.driver, fixture.name);
    const readBulk = async () => module.withContext(grant, async () => {
      const { threads, ...listing } = await module.services.bulkListing({ scope, resource, page: { limit: 24, cursor: resourceCursor } });
      return { listing, threads };
    });
    const old = await measure(true, true, read);
    const updated = await measure(false, true, read);
    expect(updated.page).toEqual(old.page);
    expect(updated.page.threads).toHaveLength(24);
    expect(updated.page.listing.nextCursor).not.toBeNull();
    for (const { comments } of updated.page.threads) {
      expect(comments?.records).toHaveLength(4);
      expect(comments?.records.some((record) => record.kind === 'comment-revision' && record.body.text === 'edited reply')).toBe(true);
    }
    const timings = { before: [] as number[], after: [] as number[] };
    for (const before of [true, false, false, true]) {
      const { ms } = await measure(before, false, read);
      timings[before ? 'before' : 'after'].push(Number(ms.toFixed(2)));
    }
    const explain = (statements: typeof old.coverage) =>
      fixture.tx.run(true, (session) => explainCoverage(session, fixture.name, statements));
    const plans = { before: await explain(old.coverage), after: await explain(updated.coverage) };
    const depths = await fixture.tx.run(true, (session) => coverageDepths(session, fixture.name, old.coverage));
    const metrics = (page: typeof old, plan: typeof plans.before) => ({
      sql: page.sql, coverageQueries: page.coverage.length, mapGet: page.mapGet,
      coverageMs: plan.coverageMs, coverageMapGet: plan.coverageMapGet,
    });
    console.log('COVERAGE_BULK', JSON.stringify({ depths, timings, before: metrics(old, plans.before), after: metrics(updated, plans.after) }));
    for (const [version, { samples }] of Object.entries(plans))
      console.log(`COVERAGE_EXPLAIN ${version} (resource, then thread)\n${samples.map((lines) => lines.join('\n')).join('\n\n')}`);
    expect(depths).toEqual({ 1: 120, 2: 120, 3: 96 });
    expect(old.coverage).toHaveLength(25);
    expect(updated.coverage).toHaveLength(25);
    expect(plans.before.coverageMapGet).toBe(1008);
    expect(plans.after.coverageMapGet).toBe(792);
    expect(updated.mapGet).toBeLessThan(old.mapGet);
    const bulk = await measure(false, true, readBulk);
    expect(bulk.page).toEqual(updated.page);
    const pageMs = { before: [] as number[], after: [] as number[] };
    for (const before of [true, false, false, true]) {
      const { ms } = await measure(false, false, before ? read : readBulk);
      pageMs[before ? 'before' : 'after'].push(Number(ms.toFixed(2)));
    }
    const totals = ({ sql, mapGet, breakdown }: typeof bulk) => ({ sql, mapGet, breakdown });
    console.log('COMMENTS_PAGE_BATCH', JSON.stringify({ pageMs, before: totals(updated), after: totals(bulk) }));
    expect(bulk.sql).toBeLessThanOrEqual(32);
    expect(bulk.mapGet).toBeLessThan(updated.mapGet);
    resourceCursor = updated.page.listing.nextCursor;
    expect(await readBulk()).toEqual(await read());
  });
  it('keeps head order and resumes each batched thread at its own cursor', async () => {
    const { bound, capacity, scope, grant, module } = host;
    const resource = conformanceResource(scope, 'coverage-pagination');
    const threadIds = ['pagination-a', 'pagination-b'];
    const comments = threadIds.map((threadId) => {
      const thread = createThreadStructureRevision(null, {
        scope, threadId, trigger: 'initial-registration', primary: conformanceTarget(resource),
        annotationId: null, provenance: conformanceProvenance(),
      }, capacity);
      const entries = Array.from({ length: 10 }, (_, i) => createCommentRevision(null, {
        scope, threadId, commentId: `${threadId}-${i}`, parentCommentId: null,
        structureRevision: { id: threadId, hash: thread.hash }, annotationPin: null,
        body: conformanceBody(`comment ${i}`),
        provenance: conformanceProvenance('author-1', i % 2 ? 10 : 9),
      }, capacity));
      return { thread, entries };
    });
    for (const { thread, entries } of comments)
      await bound.commitAtomic(commentsImportDataEffects([thread, ...[...entries].reverse()]));
    await module.withContext(grant, async () => {
      const bulk = await module.services.bulkListing({ scope, resource, page: { limit: 24, cursor: null } });
      expect(bulk.threads.map(({ threadId }) => threadId)).toEqual(threadIds);
      for (const [index, { threadId, comments: first }] of bulk.threads.entries()) {
        expect(first?.records).toHaveLength(8);
        expect(first?.nextCursor).toEqual(expect.any(String));
        const second = await module.services.listThreadComments({
          scope, threadId, page: { limit: 8, cursor: first!.nextCursor },
        });
        const { entries } = comments[index]!;
        expect([...first!.records, ...second!.records]).toEqual([0, 2, 4, 6, 8, 1, 3, 5, 7, 9].map((i) => entries[i]));
        expect(second?.nextCursor).toBeNull();
      }
    });
  });
  it('rejects the whole page when a batched child statement aborts the transaction', async () => {
    const { fixture, scope, grant, module } = host;
    const resource = conformanceResource(scope, 'coverage-page');
    const driver = fixture.options.driver;
    const transaction = driver.transaction.bind(driver);
    let failed = false;
    driver.transaction = (options, run) => transaction(options, (session) => run({
      execute(statement) {
        if (!failed && statement.text.includes('AS batch_slot') && statement.text.includes('WITH heads AS')) {
          failed = true;
          return session.execute({ text: 'SELECT 1 / 0', values: [] });
        }
        return session.execute(statement);
      },
    }));
    try {
      await module.withContext(grant, async () => {
        await expect(module.services.bulkListing({ scope, resource, page: { limit: 24, cursor: null } }))
          .rejects.toMatchObject({ code: 'unavailable', sqlState: '22012' });
        expect(failed).toBe(true);
      });
    } finally {
      driver.transaction = transaction;
    }
  });
  it('keeps shared state and withholds a personal lifecycle event from another principal', async () => {
    const { scope, grant, module, capacity } = host;
    const resource = conformanceResource(scope, 'coverage-page');
    await module.withContext(grant, async () => {
      const page = { limit: 24, cursor: null };
      const initial = await module.services.bulkListing({ scope, resource, page });
      const threadId = initial.threads[0]!.threadId;
      const input = { scope, objectKind: 'thread' as const, objectId: threadId, action: 'archive' as const,
        reason: null, actor: { principal: 'other-user' } };
      const shared = createLifecycleEvent([], { ...input, archiveKind: 'shared' }, capacity);
      await module.store.appendLifecycleEvent(scope, 'thread', threadId, shared, { kind: 'creation', aggregateVersion: 0 });
      const closed = await module.services.bulkListing({ scope, resource, page });
      expect(closed.states[0]?.archived).toBe(true);
      expect(closed.threads[0]?.lifecycle?.records).toEqual([shared]);
      const personal = createLifecycleEvent([shared], { ...input, archiveKind: 'personal' }, capacity);
      await module.store.appendLifecycleEvent(scope, 'thread', threadId, personal, { kind: 'revision', revisionHash: shared.hash });
      const hidden = await module.services.bulkListing({ scope, resource, page });
      expect(hidden.states[0]?.archived).toBe(true);
      expect(hidden.threads[0]?.lifecycle).toBeNull();
      expect(hidden.threads[0]?.comments).toEqual(closed.threads[0]?.comments);
      host.authority.allowed = false;
      try {
        await expect(module.services.bulkListing({ scope, resource, page })).rejects.toMatchObject({ code: 'denied' });
      } finally {
        host.authority.allowed = true;
      }
    });
  });
});
