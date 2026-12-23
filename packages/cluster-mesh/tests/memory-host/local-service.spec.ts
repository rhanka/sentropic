// The memory as the owner gets it: the service, its memory process, SQLite and
// the hook command are the real programs, compiled from this package.
import { existsSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecallScreen, findLostStore } from '../../src/memory-host/module-main.js';
import type { MemoryHostStatus } from '../../src/memory-host/host-contract.js';
import { createHome } from './fixture.js';
import { alive, compilePackage, createAccount, holdOpening, type Account } from './installed-service.js';

/** What every hook must respect, the start of its process included. */
const HOOK_LIMIT_MS = 2_000;
/** Longer than the 9 s in which a memory process that waits for nothing must close. */
const LONG_OPENING_MS = 12_000;
const typed = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', prompt });

// Each case runs several real programs, and each commit reaches the disk.
describe('memory in the installed local service', { timeout: 90_000 }, () => {
  let place: string;
  let account: Account;
  const places: string[] = [];
  beforeAll(() => { place = compilePackage(); places.push(place); }, 90_000);
  afterAll(() => { for (const folder of places) rmSync(folder, { recursive: true, force: true }); });
  beforeEach(async () => { account = await createAccount(place); });
  afterEach(() => account.remove(), 30_000);

  const recorded = (position: string) => vi.waitFor(async () => { expect(await account.position()).toBe(position); }, { timeout: 10_000, interval: 50 });
  /** The block a CLI shows its model. A slow answer is not a failure of the recall: the next message asks again. */
  const recalledBy = (cli: 'claude' | 'codex') => vi.waitFor(async () => {
    const { out } = await account.hook(cli, { hook_event_name: 'SessionStart', source: 'startup' });
    const block = (JSON.parse(out || '{}') as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
    if (!block?.startsWith('Data recalled')) throw new Error(`no block: ${out}`);
    return block;
  }, { timeout: 20_000, interval: 100 });

  it('should keep the position and the enrolment when memory restarts', async () => {
    account.serve();
    const first = await account.serving();
    const hook = await account.hook('claude', typed('Keep the position.'));
    expect(hook).toMatchObject({ code: 0, err: '' });
    expect(hook.ms).toBeLessThan(HOOK_LIMIT_MS);
    await recorded('1');
    const restart = await account.run('restart', 'memory');
    expect(restart.code, restart.err).toBe(0);
    expect(await account.serving()).not.toBe(first);
    expect(await account.position()).toBe('1');
    const status = await account.run('memory', 'status');
    expect(status).toMatchObject({ code: 0, err: '' });
    expect(status.out).toContain('recording on, position 1, kept 365 days');
    expect(status.out).toContain('claude: active');
    expect(status.out).toContain('codex: active');
    const doctor = await account.run('doctor');
    expect(doctor.code, doctor.out).toBe(0);
  });

  it('should give another CLI the text of the first after a restart, and mark what is masked', async () => {
    account.serve();
    await account.serving();
    await account.hook('claude', typed('The marker is MEM-7K2Q, the password=hunter2hunter2.'));
    await recorded('1');
    expect((await account.run('restart', 'memory')).code).toBe(0);
    for (const text of [await recalledBy('codex'), (await account.run('memory', 'recall', '--cli', 'codex')).out]) {
      expect(text).toContain('owner via claude');
      expect(text).toContain('The marker is MEM-7K2Q, the password=[masked]');
      expect(text).toContain('- Masked passages: 1.');
      expect(text).not.toContain('hunter2');
    }
    // The recall wrote nothing.
    expect(await account.position()).toBe('1');
  });

  it('should record a text sent while the journal loads, once it is open', async () => {
    const held = holdOpening(place);
    places.push(held.place);
    await account.remove();
    account = await createAccount(held.place);
    account.serve();
    await vi.waitFor(() => { expect(existsSync(account.socket('memory.sock'))).toBe(true); }, { timeout: 20_000 });
    const hook = await account.hook('claude', typed('Sent while the journal loads.'));
    expect(hook.code).toBe(0);
    expect(hook.ms).toBeLessThan(HOOK_LIMIT_MS);
    expect((await account.memory()).state).toBe('starting');
    const status = await account.run('memory', 'status');
    expect(status.code).toBe(1);
    expect(status.out).toContain('Memory: opening. Messages sent now are kept and written once it is open.');
    expect(existsSync(account.database)).toBe(false);
    held.open();
    await account.serving();
    await recorded('1');
    expect(await account.send('Sent while the journal loads.')).toMatchObject({ state: 'duplicate' });
  });

  it('should write a text that waits for the opening before it stops, exactly once', async () => {
    const held = holdOpening(place);
    places.push(held.place);
    await account.remove();
    account = await createAccount(held.place);
    const service = account.serve();
    await vi.waitFor(() => { expect(existsSync(account.socket('memory.sock'))).toBe(true); }, { timeout: 20_000 });
    expect((await account.hook('claude', typed('Sent just before the stop.'))).ms).toBeLessThan(HOOK_LIMIT_MS);
    service.child.kill('SIGTERM');
    await vi.waitFor(() => { expect(existsSync(account.socket('control.sock'))).toBe(false); }, { timeout: 5_000 });
    await delay(LONG_OPENING_MS); // the opening of a large journal lasts longer than an ordinary stop
    held.open();
    expect((await service.ended).code).toBe(0);
    account.serve();
    await account.serving();
    expect(await account.position()).toBe('1');
    expect(await account.send('Sent just before the stop.')).toMatchObject({ state: 'duplicate' });
  });

  it('should not wait longer at a stop for a recall or a status, nor speak of a loss', async () => {
    const held = holdOpening(place);
    places.push(held.place);
    await account.remove();
    account = await createAccount(held.place);
    const service = account.serve();
    await vi.waitFor(() => { expect(existsSync(account.socket('memory.sock'))).toBe(true); }, { timeout: 20_000 });
    await account.hook('claude', { hook_event_name: 'SessionStart', source: 'startup' });
    expect((await account.run('memory', 'status')).out).toContain('Memory: opening.');
    const asked = Date.now();
    service.child.kill('SIGTERM');
    expect((await service.ended).code).toBe(0);
    expect(Date.now() - asked).toBeLessThan(25_000); // 9 s, but 45 s when a text waits
    held.open();
    account.serve();
    await account.serving();
    expect((await account.run('status')).out).not.toContain('may have been lost');
  });

  it('should let the hook leave in time while SQLite is frozen, and record its text exactly once', async () => {
    account.serve();
    const sqlite = account.sqliteOf(await account.serving());
    await account.hook('claude', typed('Before the freeze.'));
    await recorded('1');
    process.kill(sqlite, 'SIGSTOP');
    try {
      const hook = await account.hook('claude', typed('During the freeze.'));
      expect(hook.code).toBe(0);
      expect(hook.ms).toBeLessThan(HOOK_LIMIT_MS);
    } finally {
      process.kill(sqlite, 'SIGCONT');
    }
    await recorded('2');
    expect(await account.send('During the freeze.')).toMatchObject({ state: 'duplicate' });
    expect(await account.position()).toBe('2');
  });

  it('should continue the session when the memory process is killed at any commit of a write', async () => {
    const service = account.serve();
    let pid = await account.serving();
    const wal = `${account.database}-wal`;
    const written = () => statSync(wal, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
    // Killed at once, then after the first, the second and the third time the write reaches the file.
    for (const commits of [0, 1, 2, 3]) {
      let [seen, last, over] = [0, written(), false];
      const sent = account.send(`Killed after ${commits} commits.`).then(() => { over = true; }, () => { over = true; });
      while (seen < commits && !over) {
        await new Promise((next) => { setImmediate(next); });
        const now = written();
        if (now !== last) [seen, last] = [seen + 1, now];
      }
      process.kill(pid, 'SIGKILL');
      await sent;
      pid = await account.serving(pid);
      const before = Number(await account.position());
      expect(await account.send(`Another text after ${commits} commits.`)).toMatchObject({ state: 'recorded' });
      expect(await account.position()).toBe(String(before + 1));
    }
    const events = Number(await account.position());
    expect(events).toBeGreaterThanOrEqual(4);
    service.child.kill('SIGTERM');
    expect((await service.ended).code).toBe(0);
    const db = new DatabaseSync(account.database, { readOnly: true });
    const count = (part: string) => (db.prepare("SELECT COUNT(*) AS n FROM cm_scope_rows WHERE kind = 'record' AND instr(entry_key, ?) > 0").get(part) as { n: number }).n;
    try { expect({ turns: count('session-turn'), events: count('event-v1') }).toEqual({ turns: events, events }); } finally { db.close(); }
  });

  it('should end and come back by itself when the SQLite process dies, then record', async () => {
    account.serve();
    const first = await account.serving();
    await account.hook('claude', typed('Before the loss.'));
    await recorded('1');
    process.kill(account.sqliteOf(first), 'SIGKILL');
    // This text may be lost; it makes the loss seen before the next check.
    await account.hook('claude', typed('At the loss.'));
    expect(await account.serving(first)).not.toBe(first);
    expect(alive(first)).toBe(false);
    expect((await account.memory()).reason).toBe('exit-1');
    const position = Number(await account.position());
    await account.hook('claude', typed('After the loss.'));
    await recorded(String(position + 1));
  });

  it('should refuse a second service and leave the first alone', async () => {
    account.serve();
    const pid = await account.serving();
    const second = await account.run('serve');
    expect(second.code).toBe(3);
    expect(second.err).toContain('service-already-running');
    expect(await account.memory()).toMatchObject({ state: 'serving', pid, failures: 0 });
    expect(await account.send('Still served.')).toMatchObject({ state: 'recorded' });
  });

  it('should let a CLI start in time when the service is stopped, and say so', async () => {
    const start = await account.hook('claude', { hook_event_name: 'SessionStart', source: 'startup' });
    expect(start.code).toBe(0);
    expect(start.ms).toBeLessThan(HOOK_LIMIT_MS);
    expect(JSON.parse(start.out)).toMatchObject({ systemMessage: expect.stringContaining('Memory off') });
    const text = await account.hook('claude', typed('Nobody listens.'));
    expect(text.code).toBe(0);
    expect(text.ms).toBeLessThan(HOOK_LIMIT_MS);
    expect(existsSync(account.database)).toBe(false);
  });
});

describe('the parts of the memory process', () => {
  const statusOf = (position: string | null, recordedSinceStart = 0, recording = true): MemoryHostStatus => ({ pid: 1, startedAt: '', workspaces: [
    { workspaceId: 'demo', recording, retentionDays: 365, position, clients: [{ cli: 'claude', access: 'active', expiresAt: '', receivesText: true, recordedSinceStart }] }] });

  it('should call a store lost only when a recording workspace had a position', () => {
    const opened = new Set<string>();
    expect(findLostStore(statusOf(null), opened), 'not opened yet').toBeUndefined();
    expect(findLostStore(statusOf(null, 1), opened), 'opened by a message').toBe('demo');
    expect(findLostStore(statusOf('0'), opened)).toBeUndefined();
    expect(findLostStore(statusOf(null), opened)).toBe('demo');
    expect(findLostStore(statusOf(null, 1, false), opened), 'recording was turned off').toBeUndefined();
  });

  it('should count the marks of the hook with its own, and withhold a private key', async () => {
    const home = createHome();
    try {
      await home.enrol();
      const screen = createRecallScreen(home.stateDir);
      expect(screen(`[masked] and ghp_${'A'.repeat(36)}`)).toEqual({ text: '[masked] and [masked]', masked: 2 });
      expect(screen('nothing')).toEqual({ text: 'nothing', masked: 0 });
      expect(screen('-----BEGIN PRIVATE KEY-----')).toBeUndefined();
    } finally {
      await home.remove();
    }
  });
});
