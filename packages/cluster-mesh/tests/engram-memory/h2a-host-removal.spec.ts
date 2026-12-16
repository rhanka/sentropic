// MEM-C1 round 2, ruling 4: a removed decision is gone. The proof goes through
// the published host adapter, on real PostgreSQL and the cold-installed Engram:
// once the projection is invalidated, neither search nor a direct get returns
// it, for its own session, for another one, and after a restart.
import { findMemoryTool } from '@sentropic/mcp-platform/memory';
import { afterEach, describe, expect, it } from 'vitest';
import { pgEnabled } from '../storage/pg-driver.js';
import { ASSIGNED, DECISION, OWNER, TENANT, decision, openClosingService, pgSessionDb, type PgHost } from './closing-host.js';
import { CONDUCTOR, OTHER, callOf, openCentral } from './h2a-central.js';
import { memoryMcpDefinition } from './mcp-host.js';
import { memoryPgHost } from './pg-host.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const purpose_ref = 'purpose-memory';
/** One process of the deployment: the durable service and the central that consumes it. */
const boot = async (pg: PgHost) => {
  const host = await memoryMcpDefinition(TENANT, { pg });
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
    let central = await boot(pg);
    await central.service.enrollment.set({ enrolled: true, idempotencyKey: 'opt-in-1', reasonRef: 'fixture:owner-request' }, OWNER);
    let author = central.as('a');
    const admit = async (key: string, text: string): Promise<string> => {
      const { candidate_id } = await author.ok('capture', decision(`${key}-capture`, text));
      return (await author.ok('request_admission', { candidate_id, idempotency_key: `${key}-admit` })).outcome.record_id;
    };
    const kept = await admit('kept', `${DECISION} Kept.`);
    const removed = await admit('removed', DECISION);
    expect((await author.search()).sort()).toEqual([kept, removed].sort());
    const read = await author.call('get', { record_id: removed, purpose_ref });
    expect(Object.keys(read).sort(), 'the published envelope, not its MCP wrapper').toEqual(
      [...(findMemoryTool('engram_memory_get')!.outputSchema as any).oneOf[0].required].sort());
    expect(read.output.value.record.record_id).toBe(removed);

    // Authorized forget of an admitted record.
    const forgotten = await author.ok('forget', { record_id: removed, idempotency_key: 'removed-forget', reason_ref: 'fixture:reason' });
    expect(forgotten).toMatchObject({ receipt: { operation: 'tombstone', to_state: 'tombstoned' }, projection_invalidation: 'complete' });
    // Withdrawal of a pending candidate: it never had a record, and it can no longer get one.
    const { candidate_id } = await author.ok('capture', decision('withdrawn-capture', `${DECISION} Withdrawn.`));
    expect(await author.ok('withdraw', { candidate_id, idempotency_key: 'withdrawn-withdraw', reason_ref: 'fixture:reason' }))
      .toMatchObject({ receipt: { operation: 'withdraw', from_state: 'pending', to_state: 'withdrawn' } });

    const proveAbsence = async () => {
      for (const reader of [author, central.as('b', OTHER)]) {
        await absent(reader, removed);
        expect(await reader.search(), 'only the kept decision is recalled').toEqual([kept]);
        expect((await reader.ok('get', { record_id: kept, purpose_ref })).record.record_id).toBe(kept);
      }
      expect(await author.call('get', { record_id: candidate_id, purpose_ref })).toMatchObject({ ok: false });
      expect(await author.call('request_admission', { candidate_id, idempotency_key: 'withdrawn-admit' })).toMatchObject({ ok: false });
    };
    await proveAbsence();
    await central.service.close();
    central = await boot(pg);
    author = central.as('a');
    await proveAbsence();

    expect(central.contexts.every(({ principalRef }) => [CONDUCTOR, OTHER].includes(principalRef))).toBe(true);
    await expect(central.registration.service(OTHER).callTool('engram_memory_search', { query: 'q', purpose_ref }, callOf('a')))
      .rejects.toMatchObject({ code: 'memory_session_unverified' });
    await central.service.close();
  }, 120_000);
});
