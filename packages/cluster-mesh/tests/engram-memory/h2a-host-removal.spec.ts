// MEM-C1 round 2, ruling 4: a removed decision is gone. The proof goes through
// the published host adapter, on real PostgreSQL and the cold-installed Engram:
// once the projection is invalidated, neither search nor a direct get returns
// it, for its own session, for another one, and after a restart.
import { findMemoryTool } from '@sentropic/mcp-platform/memory';
import { afterEach, describe, expect, it } from 'vitest';
import { pgEnabled } from '../storage/pg-driver.js';
import { ASSIGNED, DECISION, OWNER, TENANT, decision, openClosingService, pgSessionDb, type PgHost } from './closing-host.js';
import { CONDUCTOR, OTHER, callOf, openCentral } from './h2a-central.js';
import { DEADLINE } from './mcp-dependencies.js';
import { memoryMcpDefinition } from './mcp-host.js';
import { memoryPgHost } from './pg-host.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const purpose_ref = 'purpose-memory';
/** One process of the deployment: the durable service and the central that consumes it.
 * `derived` is an index the deployment keeps beside the store; the engine's cascade removes from it. */
const boot = async (pg: PgHost, derived: Set<string>) => {
  const cover = async (through_cursor: string) => {
    const receipt = await service.governed!.runtime()!.invalidateProjections({ through_cursor,
      authorization: { credential: `credential-${TENANT}` }, deadline_at: DEADLINE });
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ ok: true });
    return receipt.ok ? { complete: receipt.value.complete, coverage_digest: receipt.value.receipt_digest } : { complete: false };
  };
  const host = await memoryMcpDefinition(TENANT, { pg, coverage: cover, surfaces: [{ projection_id: 'derived-index', invalidate: async (batch) => {
    for (const { record_id } of batch.removals) derived.delete(record_id);
    return { ok: true, value: { projection_id: 'derived-index', cursor: batch.through_cursor_inclusive, digest: batch.batch_digest } };
  } }] });
  const { service } = await openClosingService({ sessionDb: await pgSessionDb(pg), governed: host.definition });
  const contexts: { principalRef: string; mandateId?: string }[] = [];
  const { registration } = await openCentral(service, ({ principalRef, args, mandate }) => {
    contexts.push({ principalRef, ...(mandate === undefined ? {} : { mandateId: mandate.mandateId }) });
    return host.context(args);
  });
  /** The calls of one session, under the principal that opened it. */
  const as = (name: string, principalRef = CONDUCTOR) => {
    const port = registration.service(principalRef);
    const call = async (tool: string, args: Record<string, unknown>) =>
      await port.callTool(`engram_memory_${tool}`, args, callOf(name, tool === 'capture' ? ASSIGNED : undefined)) as any;
    const ok = async (tool: string, args: Record<string, unknown>) => {
      const answer = await call(tool, args);
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, output: { schema_version: 1 } });
      return answer.output.value;
    };
    return { call, ok, search: async () => (await ok('search', { query: 'which eviction policy', purpose_ref, limit: 8 }))
      .records.map((item: any) => item.record.record_id) as string[] };
  };
  return { service, as, contexts, registration };
};
const absent = async (reader: ReturnType<Awaited<ReturnType<typeof boot>>['as']>, record_id: string) => {
  expect(await reader.search()).not.toContain(record_id);
  expect(await reader.call('get', { record_id, purpose_ref })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
};

describe('removal through the published host adapter', () => {
  it.skipIf(!pgEnabled)('forgottenAndWithdrawnDecisionsAreAbsentFromSearchAndGetAfterInvalidationAndRestart', async () => {
    const pg = await memoryPgHost();
    cleanups.push(() => pg.close());
    const derived = new Set<string>();
    let central = await boot(pg, derived);
    await central.service.enrollment.set({ enrolled: true, idempotencyKey: 'opt-in-1', reasonRef: 'fixture:owner-request' }, OWNER);
    let author = central.as('a');
    const admit = async (key: string, text: string): Promise<string> => {
      const { candidate_id } = await author.ok('capture', decision(`removal-${key}-capture-0001`, text));
      const { record_id } = (await author.ok('request_admission', { candidate_id, idempotency_key: `removal-${key}-admit-0001` })).outcome;
      derived.add(record_id);
      return record_id;
    };
    const kept = await admit('kept', `${DECISION} Kept.`);
    const removed = await admit('removed', DECISION);
    expect((await author.search()).sort()).toEqual([kept, removed].sort());
    const read = await author.call('get', { record_id: removed, purpose_ref });
    expect(Object.keys(read).sort(), 'the published envelope, not its MCP wrapper').toEqual(
      [...(findMemoryTool('engram_memory_get')!.outputSchema as any).oneOf[0].required].sort());
    expect(read.output.value.record.record_id).toBe(removed);

    // Authorized forget of an admitted record.
    const forgotten = await author.ok('forget', { record_id: removed, idempotency_key: 'removal-removed-forget-0001', reason_ref: 'fixture:reason' });
    expect(forgotten).toMatchObject({ receipt: { operation: 'tombstone', to_state: 'tombstoned' },
      projection_invalidation: 'complete', coverage_receipt_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    expect([...derived], 'the invalidation reached the derived index').toEqual([kept]);
    // Withdrawal of a pending candidate: it never had a record, and it can no longer get one.
    const { candidate_id } = await author.ok('capture', decision('removal-withdrawn-capture-0001', `${DECISION} Withdrawn.`));
    expect(await author.ok('withdraw', { candidate_id, idempotency_key: 'removal-withdrawn-withdraw-0001', reason_ref: 'fixture:reason' }))
      .toMatchObject({ receipt: { operation: 'withdraw', from_state: 'pending', to_state: 'withdrawn' } });

    let attempt = 1000;
    const proveAbsence = async (admission: string) => {
      for (const reader of [author, central.as('b', OTHER)]) {
        await absent(reader, removed);
        expect(await reader.search(), 'only the kept decision is recalled').toEqual([kept]);
        expect((await reader.ok('get', { record_id: kept, purpose_ref })).record.record_id).toBe(kept);
      }
      expect(await author.call('get', { record_id: candidate_id, purpose_ref })).toMatchObject({ ok: false });
      expect(await author.call('request_admission', { candidate_id, idempotency_key: `removal-withdrawn-admit-${attempt += 1}` }),
        'a withdrawn candidate never becomes a record').toMatchObject({ ok: false, error: { code: admission } });
    };
    // This engine still holds the withdrawn candidate as pending: the durable store refuses its commit.
    await proveAbsence('MUTATION_OUTCOME_UNKNOWN');
    await proveAbsence('MUTATION_OUTCOME_UNKNOWN'); // and the refused admission left nothing behind
    await central.service.close();
    central = await boot(pg, derived);
    author = central.as('a');
    await proveAbsence('NOT_FOUND');

    expect(central.contexts.every(({ principalRef }) => [CONDUCTOR, OTHER].includes(principalRef))).toBe(true);
    await expect(central.registration.service(OTHER).callTool('engram_memory_search', { query: 'q', purpose_ref }, callOf('a')))
      .rejects.toMatchObject({ code: 'memory_session_unverified' });
    await central.service.close();
  }, 120_000);
});
