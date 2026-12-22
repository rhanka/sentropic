// A session turn and the event that cites it are one commit: a stop between the
// two must neither keep a text nobody was told about nor block the session.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryService, openSqliteSessionDb, SESSION_FRONT_OUTBOX_CHAIN } from '../../src/compose/memory.js';
import { createKernelSessionDb, sealedTurnRecord } from '../../src/memory/access-port.js';
import { createModuleRegistry } from '../../src/modules/registry.js';
import type { SessionDbKernelPort } from '../../src/session-db/kernel.js';
import type { AtomicUnit } from '../../src/storage/atomic.js';
import { StorageUnavailableError } from '../../src/storage/errors.js';
import { digest, mandateFor, OWNER, scope, session, sessionEvent, TENANT, trustRoot, WORKSPACE } from '../engram-memory/closing-host.js';
import { NOW } from '../engram-memory/mcp-dependencies.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const cli = (name: string) => mandateFor({ name, instance: `memory:${name}`, rights: ['memory:capture', 'memory:context:assemble'] });
const [CLAUDE, CODEX] = [cli('claude'), cli('codex')];
const event = (ordinal: number, text: string) => sessionEvent({ session: 'a', ordinal, text, mandateRef: CLAUDE.mandateRef });
const times = (block: string | undefined, text: string): number => block!.split(text).length - 1;
const appends = (units: readonly AtomicUnit[]) => units.flatMap((unit) => unit.appends).filter(({ chainId }) => chainId === SESSION_FRONT_OUTBOX_CHAIN);
const records = (units: readonly AtomicUnit[], text: string) => units.flatMap((unit) => unit.records).filter(({ bytes }) => bytes.data.includes(text));

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-and-event-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const storage = (dir = folder()) => {
  const path = join(dir, 'session-db.db');
  const open = async () => {
    const real = openSqliteSessionDb({ path, scope, principalId: 'memory-service' });
    /** What each committed transaction wrote; a step before the transaction of an event, once its turn was read; a fault once the event is staged. */
    const commits: AtomicUnit[][] = [];
    const fault: { beforeCommit?: () => void; beforeEvent?: () => Promise<unknown>; onEvent?: () => void; afterEvent?: () => void } = {};
    let turnRead = false;
    const kernel: SessionDbKernelPort = { ...real.kernel, readRecord: (key) => { turnRead ||= key.includes('session-turn'); return real.kernel.readRecord(key); }, transact: async (options, operation) => {
      if (turnRead) await fault.beforeEvent?.();
      turnRead = false;
      let units: AtomicUnit[] = [];
      const done = await real.kernel.transact(options, (tx) => {
        units = [];
        return operation({ findIdempotency: (selector) => tx.findIdempotency(selector), readRecord: (key) => tx.readRecord(key),
          readHead: (chainId) => tx.readHead(chainId), readAggregate: (key) => tx.readAggregate(key),
          apply: async (unit) => {
            await tx.apply(unit);
            units.push(unit);
            fault.beforeCommit?.();
            if (appends([unit]).length > 0) fault.onEvent?.();
          } });
      });
      commits.push(units);
      if (appends(units).length > 0) fault.afterEvent?.();
      return done;
    } };
    const service = await createMemoryService({ modules: createModuleRegistry(), sessionDb: { ...real, kernel }, trustRoot, storeId: 'store', fenceId: 'fence',
      tenantId: TENANT, workspaceId: WORKSPACE, scopeRef: `scope-${TENANT}`, mode: 'embedded-local', remote: { probe: async () => undefined },
      drainUnit: async () => undefined, clock: () => NOW, audit: () => undefined, recall: { timeZone: 'UTC' } });
    await service.enrollment.set({ enrolled: true, idempotencyKey: 'opt-in', reasonRef: 'fixture:owner-request' }, OWNER);
    const turns = createKernelSessionDb(real.kernel);
    return { service, commits, fault, turn: (ordinal: number) => turns.readEntry('a', `entry-${ordinal}`),
      seal: (ordinal: number, text: string) => turns.writeEntry({ sessionId: 'a', entryId: `entry-${ordinal}`, ordinal, contentDigest: digest(text), transcriptUtf8: text }),
      position: async () => (await real.kernel.readChain(SESSION_FRONT_OUTBOX_CHAIN)).length };
  };
  /** The files as they are now, which is what a killed process leaves. */
  const image = () => { const copy = folder(); cpSync(dir, copy, { recursive: true }); return storage(copy); };
  return { open, image, bytes: () => readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8')).join(''),
    rows: () => {
      const db = new DatabaseSync(path, { readOnly: true });
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
      const counts = tables.map(({ name }) => [name, (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]);
      db.close();
      return counts;
    } };
};

// Every event is several fsynced commits: the 5 s unit default is too tight for a loaded runner.
describe('a session turn and its event', { timeout: 60_000 }, () => {
  it('should keep no text when the event cannot be committed, and record another text in the same session', async () => {
    const { open, bytes } = storage();
    const stopped = await open();
    stopped.fault.onEvent = () => { throw new StorageUnavailableError('stopped before the commit'); };
    await expect(stopped.service.journal.deliver(event(1, 'text that was lost'), CLAUDE)).rejects.toMatchObject({ code: 'cluster_mesh_memory_degraded' });
    expect(await stopped.turn(1)).toBeNull();
    await stopped.service.close();
    expect(bytes()).not.toContain('text that was lost');

    const { service, turn, position } = await open();
    expect(await service.journal.deliver(event(1, 'the next text'), CLAUDE)).toMatchObject({ status: 'recorded', cursor: '1' });
    expect(await turn(1)).toMatchObject({ transcriptUtf8: 'the next text' });
    expect(await position()).toBe(1);
    await service.close();
  });

  it('should continue a session from what a killed process leaves, whichever commit it was at', async () => {
    const live = storage();
    const killed = await live.open();
    const images: ReturnType<typeof storage>[] = [];
    killed.fault.beforeCommit = () => { images.push(live.image()); };
    await killed.service.journal.deliver(event(1, 'text that was lost'), CLAUDE);
    expect(images.length, 'the caller of the session, then the turn with its event').toBe(2);
    for (const left of images) {
      expect(left.bytes()).not.toContain('text that was lost');
      const { service, turn, position } = await left.open();
      expect(await turn(1)).toBeNull();
      expect(await service.journal.deliver(event(1, 'the next text'), CLAUDE)).toMatchObject({ status: 'recorded', cursor: '1' });
      expect(await turn(1)).toMatchObject({ transcriptUtf8: 'the next text' });
      expect(await position()).toBe(1);
      await service.close();
    }
    await killed.service.close();
  });

  it('should write the turn and the event of a known session in one commit', async () => {
    const { service, commits } = await storage().open();
    await service.journal.deliver(event(1, 'first'), CLAUDE);
    commits.length = 0;
    await service.journal.deliver(event(2, 'second'), CLAUDE);
    const writing = commits.filter((units) => records(units, 'second').length > 0 || appends(units).length > 0);
    expect(writing).toHaveLength(1);
    expect(appends(writing[0]!)).toHaveLength(1);
    expect(records(writing[0]!, 'second').map(({ key }) => /session-turn|event-v1/.exec(key)?.[0]).sort()).toEqual(['event-v1', 'session-turn']);
    // The same event again writes neither a turn nor an event.
    commits.length = 0;
    expect(await service.journal.deliver(event(2, 'second'), CLAUDE)).toMatchObject({ status: 'duplicate_exact' });
    expect(commits.flatMap((units) => [...appends(units), ...records(units, 'second')])).toEqual([]);
    await service.close();
  });

  it('should write no turn for an event engram refuses', async () => {
    const { service, turn, position } = await storage().open();
    const late = { ...event(1, 'too late'), deadlineAt: '2026-10-29T17:59:00.000Z' };
    await expect(service.journal.deliver(late, CLAUDE)).rejects.toThrow('deadlineAt');
    expect(await turn(1)).toBeNull();
    expect(await position()).toBe(0);
    await service.close();
  });

  it('should accept the turn an ingest sealed first, and refuse a different one', async () => {
    const { service, position } = await storage().open();
    const ingest = (ordinal: number, text: string) => service.ingest({ citation: { sessionId: 'a', entryId: `entry-${ordinal}`, ordinal, contentDigest: digest(text) },
      metamodelClass: 'turn_text', payloadDigestSha256: digest('payload'), idempotencyKey: `ingest-${ordinal}`, transcriptUtf8: text }, CLAUDE,
    { principalRef: 'memory:claude', session: { ...session('a'), sessionPseudoId: 'a' } });
    await ingest(1, 'sealed first');
    await ingest(2, 'sealed first too');
    expect(await service.journal.deliver(event(1, 'sealed first'), CLAUDE)).toMatchObject({ status: 'recorded' });
    await expect(service.journal.deliver(event(2, 'something else'), CLAUDE)).rejects.toMatchObject({ code: 'invalid_schema' });
    expect(await position()).toBe(1);
    await service.close();
  });

  it('should never overwrite a turn another writer sealed since it was read', async () => {
    const { service, fault, turn, seal, position } = await storage().open();
    fault.beforeEvent = () => seal(1, 'theirs');
    await expect(service.journal.deliver(event(1, 'ours'), CLAUDE)).rejects.toMatchObject({ code: 'cluster_mesh_memory_degraded', retriable: true });
    expect(await turn(1)).toMatchObject({ transcriptUtf8: 'theirs' });
    expect(await position()).toBe(0);
    await expect(service.journal.deliver(event(1, 'ours'), CLAUDE), 'the retry compares with the sealed turn').rejects.toMatchObject({ code: 'invalid_schema' });
    fault.beforeEvent = () => seal(2, 'the same');
    expect(await service.journal.deliver(event(2, 'the same'), CLAUDE)).toMatchObject({ status: 'recorded' });
    await service.close();
  });

  it('should write nothing for a recall, and still refuse the session of another caller', async () => {
    const { open, rows } = storage();
    const first = await open();
    await first.service.journal.deliver(event(1, 'first'), CLAUDE);
    await first.service.close();
    const before = rows();

    const { service, commits, position } = await open();
    commits.length = 0;
    expect(await service.recall(session('a'), CLAUDE)).toContain('Owner requests');
    expect(await service.recall(session('new'), CODEX)).toContain('Owner requests');
    for (const [known, caller] of [[session('a'), CODEX], [{ ...session('a'), derivedWorktreeId: `wt:${'0'.repeat(64)}` }, CLAUDE]] as const) {
      await expect(service.recall(known, caller)).rejects.toMatchObject({ code: 'session_caller_mismatch' });
    }
    expect(commits).toEqual([]);
    expect(await position()).toBe(1);
    await service.close();
    expect(rows()).toEqual(before);
  });

  it('should recall in the same run what the ordinary path recorded, and what a retry confirmed', async () => {
    const { service, fault } = await storage().open();
    // The session's own turns: their text needs no authorisation.
    expect(await service.recordSessionEvent(event(1, 'ordinary turn'), CLAUDE)).toMatchObject({ ok: true, value: { status: 'recorded' } });
    expect(times(await service.recall(session('a'), CLAUDE), 'ordinary turn')).toBe(1);
    const other = { ...sessionEvent({ session: 'b', ordinal: 1, text: 'its answer was lost', mandateRef: CLAUDE.mandateRef }) };
    fault.afterEvent = () => { fault.afterEvent = undefined; throw new StorageUnavailableError('the answer of the commit was lost'); };
    await expect(service.journal.deliver(other, CLAUDE)).rejects.toMatchObject({ retriable: true });
    expect(await service.journal.deliver(other, CLAUDE)).toMatchObject({ status: 'duplicate_exact', cursor: '2' });
    await service.journal.deliver(other, CLAUDE);
    expect(times(await service.recall(session('b'), CLAUDE), 'its answer was lost')).toBe(1);
    await service.close();
  });

  it('should refuse a second event on a front opened for the turn of the first', async () => {
    const { service, position, turn } = await storage().open();
    const seal = (ordinal: number, text: string) => sealedTurnRecord({ sessionId: 'a', entryId: `entry-${ordinal}`, ordinal, contentDigest: digest(text), transcriptUtf8: text });
    const front = service.sessionFront.ordinaryFor({ tenantId: TENANT, workspaceId: WORKSPACE, session: session('a'), mandate: CLAUDE.mandateRef }, seal(1, 'one'));
    expect(await front.recordSessionEvent(event(1, 'one'))).toMatchObject({ ok: true, value: { status: 'recorded' } });
    expect(await front.recordSessionEvent(event(1, 'one'))).toMatchObject({ ok: true, value: { status: 'duplicate_exact' } });
    expect(await front.recordSessionEvent(event(2, 'two'))).toMatchObject({ ok: false, error: { code: 'INVALID_SCHEMA', retryable: false } });
    // The same rule when another front recorded the first event before.
    const late = service.sessionFront.ordinaryFor({ tenantId: TENANT, workspaceId: WORKSPACE, session: session('a'), mandate: CLAUDE.mandateRef }, seal(1, 'one'));
    expect(await late.recordSessionEvent(event(1, 'one'))).toMatchObject({ ok: true, value: { status: 'duplicate_exact' } });
    expect(await late.recordSessionEvent(event(2, 'two'))).toMatchObject({ ok: false, error: { code: 'INVALID_SCHEMA', retryable: false } });
    expect(await position()).toBe(1);
    expect(await turn(2)).toBeNull();
    await service.close();
  });

  it('should hand the signal of the caller to the recall', async () => {
    const { service } = await storage().open();
    await service.recordSessionEvent(event(1, 'a turn'), CLAUDE);
    expect(await service.recall(session('a'), CLAUDE, undefined, AbortSignal.abort())).toContain('Owner requests, word for word, newest first:\n- unknown (failed)');
    await service.close();
  });
});
