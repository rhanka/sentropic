// MEM-C1 integrated acceptance: one production memory service from the durable
// session event to the governed recall, across a restart. The journal half runs
// on both durable kernels; the governed half needs PostgreSQL (the SQLite
// neutral assembly refuses governed queries) and is enrolled in the postgres
// lane by tests/storage/postgres-memory-closing.spec.ts.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngramSessionJournalPort } from '@sentropic/engram/session-front-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMemoryService, MEMORY_PATHS, SESSION_FRONT_OUTBOX_CHAIN, openSqliteSessionDb, type MemoryServiceSessionDb,
} from '../../src/compose/memory.js';
import { journalEntryId, type JournalMoment } from '../../src/memory/journal-reader.js';
import type { RecallOptions } from '../../src/memory/recall-view.js';
import { createModuleRegistry } from '../../src/modules/registry.js';
import { StorageUnavailableError } from '../../src/storage/errors.js';
import { pgEnabled } from '../storage/pg-driver.js';
import { memoryPgHost } from './pg-host.js';
import { compileMemoryMcpHost, memoryMcpDefinition } from './mcp-host.js';
import {
  AGENT, ASSIGNED, DECISION, FOREIGN, OTHER_AGENT, OWNER, TENANT, WORKSPACE, decision, digest, mandateFor, openClosingService, pgSessionDb, scope,
  session, sessionEvent, trustRoot, type PgHost,
} from './closing-host.js';
import { NOW } from './mcp-dependencies.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A reopenable durable session-db per backend: every call is a new kernel on the same storage. */
const backends: { name: string; enabled: boolean; storage: () => Promise<() => Promise<MemoryServiceSessionDb>> }[] = [
  { name: 'sqlite', enabled: true, storage: async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mem-c1-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return async () => openSqliteSessionDb({ path: join(dir, 'session-db.db'), scope, principalId: 'memory-service' });
  } },
  { name: 'postgres', enabled: pgEnabled, storage: async () => {
    const pg = await memoryPgHost();
    cleanups.push(() => pg.close());
    return () => pgSessionDb(pg);
  } },
];
const outbox = async (db: MemoryServiceSessionDb) =>
  (await db.kernel.readChain(SESSION_FRONT_OUTBOX_CHAIN)).map((row) => JSON.parse(row.bytes) as { cursor: string; idempotencyKey: string });
const enroll = (opened: Awaited<ReturnType<typeof openClosingService>>, enrolled = true, idempotencyKey = `opt-in-${enrolled}`) =>
  opened.service.enrollment.set({ enrolled, idempotencyKey, reasonRef: 'fixture:owner-request' }, OWNER);

// Every event is several fsynced commits: the 5 s unit default is too tight for a loaded runner.
describe.each(backends.filter((backend) => backend.enabled))('session journal on the durable $name kernel', { timeout: 60_000 }, ({ storage }) => {
  it('should journal an enrolled event exactly once and keep keys, ordinals and outbox across a restart', async () => {
    const open = await storage();
    let db = await open();
    let opened = await openClosingService({ sessionDb: db });
    await enroll(opened);
    const first = await opened.post(sessionEvent({ session: 'a', ordinal: 1 }));
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, body: { ok: true, status: 'recorded', cursor: '1' } });
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 7 }))).body).toMatchObject({ status: 'recorded', cursor: '2' });
    // The poll fallback delivers the same entry again: same key, no second effect.
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 1, deliveryPath: 'poll-scan' }))).body)
      .toMatchObject({ status: 'duplicate_exact', eventRecordId: first.body.eventRecordId });
    expect(await opened.service.sessionFront.ingestedOrdinal('a')).toBe(7);
    await opened.service.close();

    db = await open();
    opened = await openClosingService({ sessionDb: db });
    const replayed = await opened.post(sessionEvent({ session: 'a', ordinal: 1 }));
    expect(replayed.body).toMatchObject({ status: 'duplicate_exact', eventRecordId: first.body.eventRecordId,
      transactionReceiptDigest: first.body.transactionReceiptDigest });
    expect(await opened.service.sessionFront.ingestedOrdinal('a')).toBe(7);
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 3 }))).body).toMatchObject({ status: 'recorded', cursor: '3' });
    expect(await opened.service.sessionFront.ingestedOrdinal('a'), 'the high-water mark never moves back').toBe(7);
    expect((await outbox(db)).map((unit) => unit.cursor)).toEqual(['1', '2', '3']);
    expect(await opened.post(sessionEvent({ session: 'a', ordinal: 1, text: 'another turn' })))
      .toMatchObject({ status: 400, body: { error: { code: 'invalid_schema', retriable: false } } });
    expect(await outbox(db)).toHaveLength(3);
    await opened.service.close();
  });

  it('should commit the session entry before the journal and bind the session to its first caller', async () => {
    const open = await storage();
    const db = await open();
    const opened = await openClosingService({ sessionDb: db });
    await enroll(opened);
    expect((await opened.post(sessionEvent({ session: 'a' }))).status).toBe(200);
    const noted = await opened.service.callers.getSessionEntry(session('a'));
    expect(noted).toEqual({ subjectRef: 'vector:worker' });
    expect(await opened.service.callers.getSessionEntry({ ...session('a'), derivedWorktreeId: `wt:${'0'.repeat(64)}` })).toBeUndefined();
    expect(await opened.post(sessionEvent({ session: 'a', ordinal: 2 }), OTHER_AGENT))
      .toMatchObject({ status: 403, body: { error: { code: 'session_caller_mismatch', retriable: false } } });
    // A refused envelope leaves neither a session entry nor a journal unit.
    const invalid = { ...sessionEvent({ session: 'b' }), payload: { kind: 'speech_turn' } };
    expect((await opened.post(invalid)).status).toBe(400);
    expect(await opened.service.callers.getSessionEntry(session('b'))).toBeUndefined();
    expect(await outbox(db)).toHaveLength(1);
    await opened.service.close();
  });

  it('should refuse journal capture without enrollment and keep ordinary recording unchanged', async () => {
    const open = await storage();
    const db = await open();
    const opened = await openClosingService({ sessionDb: db });
    const refused = { status: 403, body: { error: { code: 'memory_journal_disabled', retriable: false } } };
    expect(await opened.post(sessionEvent({ session: 'a' }))).toMatchObject(refused);
    expect(await outbox(db)).toEqual([]);
    expect(await opened.service.callers.getSessionEntry(session('a'))).toBeUndefined();
    const ordinary = await opened.service.recordSessionEvent(sessionEvent({ session: 'a' }), AGENT);
    expect(ordinary).toMatchObject({ ok: true, value: { status: 'recorded' } });
    expect(await opened.service.recordSessionEvent(sessionEvent({ session: 'a' }), AGENT))
      .toMatchObject({ ok: true, value: { status: 'duplicate_exact' } });
    await enroll(opened);
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 2 }))).status).toBe(200);
    await enroll(opened, false);
    expect(await opened.post(sessionEvent({ session: 'a', ordinal: 3 }))).toMatchObject(refused);
    expect(await outbox(db)).toHaveLength(2);
    await opened.service.close();
  });

  it('should keep the workspace opt-in durable, audited and reserved to a lifecycle mandate of that workspace', async () => {
    const open = await storage();
    let opened = await openClosingService({ sessionDb: await open() });
    const request = { enrolled: true, idempotencyKey: 'opt-in-1', reasonRef: 'fixture:owner-request' };
    for (const mandate of [AGENT, FOREIGN]) {
      await expect(opened.service.enrollment.set(request, mandate)).rejects.toMatchObject({ code: 'authority_unverified' });
    }
    expect(await opened.service.enrollment.status()).toEqual({ enrolled: false, revision: 0 });
    const receipt = await opened.service.enrollment.set(request, OWNER);
    expect(await opened.service.enrollment.set(request, OWNER)).toEqual(receipt);
    await expect(opened.service.enrollment.set({ ...request, enrolled: false }, OWNER)).rejects.toMatchObject({ code: 'invalid_schema' });
    await opened.service.close();

    opened = await openClosingService({ sessionDb: await open() });
    expect(await opened.service.enrollment.status()).toMatchObject({ enrolled: true, revision: 1 });
    expect(await opened.service.enrollment.audit()).toEqual([expect.objectContaining({ enrolled: true, revision: 1,
      reasonRef: 'fixture:owner-request', instance: 'vector:owner', mandateDigest: OWNER.carrier.envelopeDigest })]);
    await opened.service.close();
  });

  it('should pass the verified binding to the published journal port and refuse a borrowed mandate', async () => {
    const open = await storage();
    const registry = createModuleRegistry();
    const hosts: unknown[] = [];
    const modules = { ...registry, load: async (id: string) => {
      const loaded = await registry.load(id as never);
      if (id !== 'engram-memory/session-front') return loaded;
      return { ...loaded as object, createEngramSessionJournalPort: (options: never) => {
        const port = createEngramSessionJournalPort(options);
        return { ...port, noteSessionEvent: (envelope: never, host: never) => { hosts.push(host); return port.noteSessionEvent(envelope, host); } };
      } };
    } } as unknown as ReturnType<typeof createModuleRegistry>;
    const opened = await openClosingService({ sessionDb: await open(), modules });
    await enroll(opened);
    expect((await opened.post(sessionEvent({ session: 'a', mandateRef: ASSIGNED.mandateRef }), ASSIGNED)).status).toBe(200);
    expect(hosts, 'one delivery per accepted event').toEqual([{ binding: { tenant_id: TENANT, workspace_id: WORKSPACE,
      derived_worktree_id: session('a').derivedWorktreeId, session_pseudo_id: session('a').sessionPseudoId,
      role_ref: 'AGENTS', mandate_digest: ASSIGNED.carrier.envelopeDigest, reader_is_local: false, reader_content_authorized: false } }]);
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 2, mandateRef: ASSIGNED.mandateRef }), AGENT)).status).toBe(401);
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 2 }), FOREIGN)).status).toBe(401);
    expect((await opened.post(sessionEvent({ session: 'a', ordinal: 2, workspaceId: 'workspace-foreign' }))).status).toBe(401);
    expect(hosts).toHaveLength(1);
    await opened.service.close();
  });

  it('should keep the citation ingest and answer a storage failure with the existing degraded response', async () => {
    const open = await storage();
    const real = await open();
    // The fault sits below the service's own port, where a lost connection surfaces.
    const { createSessionDbKernelPort } = await import('../../src/session-db/kernel.js');
    let down = false;
    const up = <T>(operation: () => Promise<T>): Promise<T> =>
      down ? Promise.reject(new StorageUnavailableError('connection refused')) : operation();
    const { kernel: durable } = real;
    const kernel = createSessionDbKernelPort({
      transact: (options, operation) => up(() => durable.transact(options, operation)),
      readRecord: (key) => up(() => durable.readRecord(key)),
      readAggregate: (key) => up(() => durable.readAggregate(key)),
      readChain: (chainId) => up(() => durable.readChain(chainId)),
      indexGet: (key) => up(() => durable.indexGet(key)),
    });
    const opened = await openClosingService({ sessionDb: { ...real, kernel } });
    await enroll(opened);
    const turn = { citation: { sessionId: 's1', entryId: 'e1', ordinal: 1, contentDigest: digest('raw turn') }, metamodelClass: 'turn_text',
      payloadDigestSha256: digest('payload'), idempotencyKey: 'ordinary-1', transcriptUtf8: 'raw turn' };
    const ingested = await opened.post(turn);
    expect(ingested, JSON.stringify(ingested.body)).toMatchObject({ status: 200, body: { ok: true, citation: turn.citation, pendingOutboxUnits: 1 } });
    expect((await opened.post(turn)).body).toMatchObject({ commitId: ingested.body.commitId, pendingOutboxUnits: 1 });
    down = true;
    const degraded = { status: 503, body: { error: { code: 'cluster_mesh_memory_degraded', retriable: true } } };
    expect(await opened.post(sessionEvent({ session: 'a' }))).toMatchObject(degraded);
    expect(await opened.post({ ...turn, idempotencyKey: 'ordinary-2' })).toMatchObject(degraded);
    down = false;
    expect((await opened.post(sessionEvent({ session: 'a' }))).body).toMatchObject({ status: 'recorded', cursor: '1' });
    expect((await opened.health()).body).toMatchObject({ state: expect.any(String), localFenceId: 'fence-closing' });
    expect(MEMORY_PATHS).toEqual(['/v1/health', '/v1/session-front/ingest']);
    await opened.service.close();
  });

  it('should refuse a foreign-scope mandate and an un-enrolled workspace on the citation ingest', async () => {
    const open = await storage();
    const opened = await openClosingService({ sessionDb: await open() });
    const turn = (idempotencyKey: string) => ({
      citation: { sessionId: 's1', entryId: 'e1', ordinal: 1, contentDigest: digest('raw turn') },
      metamodelClass: 'turn_text', payloadDigestSha256: digest('payload'), idempotencyKey, transcriptUtf8: 'raw turn',
    });
    await enroll(opened);
    // A signed memory:capture mandate of ANOTHER workspace never ingests here.
    expect(await opened.post(turn('citation-foreign'), FOREIGN))
      .toMatchObject({ status: 401, body: { error: { code: 'authority_unverified', retriable: false } } });
    expect(opened.service.port.status().pendingOutboxUnits).toBe(0);
    // The mandate of this very workspace still ingests its citation.
    expect((await opened.post(turn('citation-own'))).status).toBe(200);
    expect(opened.service.port.status().pendingOutboxUnits).toBe(1);
    // The citation ingest records nothing once the workspace opted out, exactly
    // as the journal and the host adapter refuse it.
    await enroll(opened, false);
    expect(await opened.post(turn('citation-opted-out')))
      .toMatchObject({ status: 403, body: { error: { code: 'memory_workspace_not_enrolled', retriable: false } } });
    expect(opened.service.port.status().pendingOutboxUnits).toBe(1);
    await opened.service.close();
  });
});

/** Two CLIs of one workspace. Roles are compared in tests/memory/recall-view.spec.ts: the vector signs one role only. */
const cli = (name: string, rights = ['memory:capture', 'memory:context:assemble']) => mandateFor({ name, instance: `memory:${name}`, rights });
const [CLAUDE, OPENCODE] = [cli('claude'), cli('opencode')];
const RECALL: RecallOptions = { timeZone: 'UTC', screen: (text) => ({ text, masked: 0 }) };
const AUTHORISED = { readerModelRef: 'provider:undeclared', readerIsLocal: false, readerContentAuthorized: true };
const turn = (moment: JournalMoment, ordinal: number, text: string) => {
  const event = sessionEvent({ session: 'a', ordinal, text, entryId: journalEntryId(moment, String(ordinal)), mandateRef: CLAUDE.mandateRef });
  return { ...event, payload: { ...event.payload, hostId: 'claude', speakerRole: moment === 'final-answer' ? 'assistant' : 'owner' } };
};

describe.each(backends.filter((backend) => backend.enabled))('session recall on the durable $name kernel', { timeout: 60_000 }, ({ storage }) => {
  const openService = async (sessionDb: MemoryServiceSessionDb, recall?: RecallOptions) => createMemoryService({
    modules: createModuleRegistry(), sessionDb, trustRoot, storeId: 'store-closing', fenceId: 'fence-closing', tenantId: TENANT, workspaceId: WORKSPACE,
    scopeRef: `scope-${TENANT}`, mode: 'embedded-local', remote: { probe: async () => undefined }, drainUnit: async () => undefined, clock: () => NOW,
    audit: () => undefined, ...(recall === undefined ? {} : { recall }) });

  it('should give what one CLI recorded to another CLI after a restart, word for word', async () => {
    const open = await storage();
    let service = await openService(await open(), RECALL);
    await service.enrollment.set({ enrolled: true, idempotencyKey: 'opt-in', reasonRef: 'fixture:owner-request' }, OWNER);
    const text = 'Objectif MEM-7K2Q :\n« la mémoire survit »';
    await service.journal.deliver(turn('owner-text', 1, text), CLAUDE);
    await service.journal.deliver(turn('owner-answer', 2, '"Couleur ?" -> "Vert"'), CLAUDE);
    // The running service follows what it records; a duplicate adds no line.
    await service.journal.deliver(turn('owner-text', 1, text), CLAUDE);
    const live = await service.recall(session('b'), OPENCODE, AUTHORISED);
    expect(live!.split(JSON.stringify(text))).toHaveLength(2);
    await service.close();

    service = await openService(await open(), RECALL);
    const block = await service.recall(session('b'), OPENCODE, AUTHORISED);
    expect(block).toBe(live);
    expect(block).toContain(`owner via claude: ${JSON.stringify(text)}`);
    expect(block).toContain(`owner via claude: ${JSON.stringify('"Couleur ?" -> "Vert"')}`);
    // A lane in its own worktree gets nothing of the conductor.
    const lane = await service.recall({ ...session('c'), derivedWorktreeId: `wt:${'0'.repeat(64)}` }, OPENCODE, AUTHORISED);
    expect(lane).not.toContain('owner via');
    await service.close();

    service = await openService(await open(), RECALL);
    const references = await service.recall(session('b'), OPENCODE);
    expect(references).toMatch(/owner via claude: \[text withheld, \d+ bytes, ref raw_/);
    expect(references).not.toContain('MEM-7K2Q');
    // The same session keeps its own text after a compaction, and nobody else can name that session.
    expect(await service.recall(session('a'), CLAUDE)).toContain(JSON.stringify(text));
    await expect(service.recall(session('a'), OPENCODE)).rejects.toMatchObject({ code: 'session_caller_mismatch' });
    await service.close();
  });

  it('should recall nothing by default, and refuse a caller without the right, the workspace or the enrolment', async () => {
    const open = await storage();
    let service = await openService(await open());
    expect(await service.recall(session('b'), OPENCODE)).toBeUndefined();
    await service.close();
    service = await openService(await open(), RECALL);
    await expect(service.recall(session('b'), OPENCODE)).rejects.toMatchObject({ code: 'memory_journal_disabled' });
    expect(await service.callers.getSessionEntry(session('b'))).toBeUndefined();
    await service.enrollment.set({ enrolled: true, idempotencyKey: 'opt-in', reasonRef: 'fixture:owner-request' }, OWNER);
    await expect(service.recall(session('b'), cli('capture-only', ['memory:capture']))).rejects.toMatchObject({ code: 'authority_unverified' });
    const foreign = mandateFor({ name: 'foreign-reader', scope: 'workspace-foreign', rights: ['memory:context:assemble'] });
    await expect(service.recall(session('b'), foreign)).rejects.toMatchObject({ code: 'authority_unverified' });
    expect(await service.recall(session('b'), OPENCODE)).toContain('Owner requests, word for word, newest first:\n- none');
    await service.close();
  });
});

/** The whole service on one PostgreSQL schema: session-db and the governed store. */
const openGoverned = async (pg: PgHost, options: Parameters<typeof memoryMcpDefinition>[1] = {}) => {
  const host = await memoryMcpDefinition(TENANT, { ...options, pg });
  const opened = await openClosingService({ sessionDb: await pgSessionDb(pg), governed: host.definition });
  const governed = await compileMemoryMcpHost(host, opened.service.governed!);
  const ok = async (tool: string, args: object) => {
    const result = await governed.call(tool, args) as any;
    expect(result, JSON.stringify(result)).toMatchObject({ isError: false, structuredContent: { ok: true } });
    return result.structuredContent.output.value;
  };
  return { ...opened, governed, ok,
    recall: async (query = 'which eviction policy') => (await ok('engram_memory_search', { query, purpose_ref: 'purpose-memory' })).records };
};
const newPg = async () => { const pg = await memoryPgHost(); cleanups.push(() => pg.close()); return pg; };

describe('governed memory on the same PostgreSQL substrate', () => {
  it.skipIf(!pgEnabled)('committedSessionDecisionSurvivesRestartAndIsRecallableOnlyAfterAdmission', async () => {
    const pg = await newPg();
    const a = await openGoverned(pg);
    await enroll(a);
    // Session A records a real event, then captures a decision with its source.
    const event = await a.post(sessionEvent({ session: 'a', text: 'Compared three eviction policies.' }));
    expect(event, JSON.stringify(event.body)).toMatchObject({ status: 200, body: { status: 'recorded' } });
    const captured = await a.ok('engram_memory_capture', decision('closing-capture-0001'));
    expect(captured.status).toBe('committed_pending');
    expect((await a.ok('engram_memory_capture', decision('closing-capture-0001'))).candidate_id).toBe(captured.candidate_id);
    expect(await a.recall(), 'a pending decision is not recallable').toEqual([]);
    // The reviewer admits it.
    const admitted = await a.ok('engram_memory_request_admission', { candidate_id: captured.candidate_id, idempotency_key: 'closing-admit-0001' });
    expect(admitted.outcome.status).toBe('accepted');
    const record_id = admitted.outcome.record_id;
    await a.service.close();

    // Another process of the service on the same storage, and another session.
    const b = await openGoverned(pg);
    expect((await b.service.enrollment.status()).enrolled).toBe(true);
    expect((await b.post(sessionEvent({ session: 'a', text: 'Compared three eviction policies.' }))).body)
      .toMatchObject({ status: 'duplicate_exact', eventRecordId: event.body.eventRecordId });
    const resolved = await b.service.resolveSession({ principalRef: 'user-memory', meta: { 'sentropic.h2a.session': session('b') } });
    expect(resolved).toMatchObject({ binding: { session_pseudo_id: session('b').sessionPseudoId, workspace_id: WORKSPACE },
      enrollment: { enrolled: true, workspace_id: WORKSPACE } });
    expect(session('b').sessionPseudoId).not.toBe(session('a').sessionPseudoId);
    const recalled = await b.recall();
    expect(recalled).toHaveLength(1);
    expect(recalled[0].record).toMatchObject({ record_id, components: [{ kind: 'decision', text: DECISION }],
      citations: [{ source_ref: 'fixture:meeting-notes/7', locator: { scheme: 'line', value: '12' } }] });
    expect((await b.ok('engram_memory_get', { record_id, purpose_ref: 'purpose-memory' })).record.record_id).toBe(record_id);

    // Withdrawal of the admitted decision removes it from every later recall.
    expect((await b.ok('engram_memory_forget', { record_id, idempotency_key: 'closing-forget-0001', reason_ref: 'fixture:reason' }))
      .receipt.to_state).toBe('tombstoned');
    expect(await b.recall()).toEqual([]);
    await b.service.close();
    const c = await openGoverned(pg);
    expect(await c.recall(), 'the removal survives a restart').toEqual([]);
    await c.service.close();
  }, 120_000);

  it.skipIf(!pgEnabled)('should keep pending, rejected, withdrawn and unauthorized items out of ordinary recall', async () => {
    const pg = await newPg();
    const refusing = await openGoverned(pg, { decide: 'reject' });
    const rejected = await refusing.ok('engram_memory_capture', decision('closing-capture-rejected'));
    expect((await refusing.ok('engram_memory_request_admission', { candidate_id: rejected.candidate_id, idempotency_key: 'closing-reject-0001' }))
      .outcome.status).toBe('rejected');
    const withdrawn = await refusing.ok('engram_memory_capture', decision('closing-capture-withdrawn', `${DECISION} Second.`));
    expect((await refusing.ok('engram_memory_withdraw', { candidate_id: withdrawn.candidate_id, idempotency_key: 'closing-withdraw-0001',
      reason_ref: 'fixture:reason' })).receipt.to_state).toBe('withdrawn');
    await refusing.ok('engram_memory_capture', decision('closing-capture-pending', `${DECISION} Third.`));
    expect(await refusing.recall()).toEqual([]);
    await refusing.service.close();

    const accepting = await openGoverned(pg);
    expect(await accepting.recall(), 'nothing becomes recallable by restarting').toEqual([]);
    const kept = await accepting.ok('engram_memory_capture', decision('closing-capture-kept', `${DECISION} Fourth.`));
    const { record_id } = (await accepting.ok('engram_memory_request_admission', { candidate_id: kept.candidate_id, idempotency_key: 'closing-keep-0001' })).outcome;
    expect(await accepting.recall()).toHaveLength(1);
    await accepting.service.close();

    // The same database, opened for another tenant: the admitted record does not exist there.
    const foreign = await memoryMcpDefinition('tenant-b', { pg });
    const other = await compileMemoryMcpHost(foreign);
    expect((await other.call('engram_memory_search', { query: 'which eviction policy', purpose_ref: 'purpose-memory' }) as any)
      .structuredContent.output.value.records).toEqual([]);
    expect(await other.call('engram_memory_get', { record_id, purpose_ref: 'purpose-memory' }))
      .toMatchObject({ isError: true, structuredContent: { ok: false, error: { code: 'NOT_FOUND' } } });
    await other.runtime.close();
  }, 120_000);

  it.skipIf(!pgEnabled)('should refuse a governed store that is not on the session-db substrate', async () => {
    const [pg, elsewhere] = [await newPg(), await newPg()];
    const host = await memoryMcpDefinition(TENANT, { pg });
    const sessionDb = await pgSessionDb(elsewhere);
    await expect(openClosingService({ sessionDb, governed: host.definition })).rejects.toThrow(/same storage substrate/);
    await host.definition.storage.kernel.ownership?.release();
  }, 60_000);
});
