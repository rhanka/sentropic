// A session turn and the event that cites it are one commit: a stop between the
// two must neither keep a text nobody was told about nor block the session.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryService, openSqliteSessionDb, SESSION_FRONT_OUTBOX_CHAIN } from '../../src/compose/memory.js';
import { createKernelSessionDb } from '../../src/memory/access-port.js';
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
    const fault: { beforeCommit?: () => void; beforeEvent?: () => Promise<unknown>; onEvent?: () => void } = {};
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
});
