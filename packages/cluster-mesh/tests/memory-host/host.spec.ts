import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { disableWorkspace, revokeClient } from '../../src/memory-host/revoke.js';
import { registerMemoryHost } from '../../src/memory-host/host.js';
import type { MemoryHostRequest, MemoryHostStatus, MemoryRecallCall } from '../../src/memory-host/host-contract.js';
import { memoryStatePaths } from '../../src/memory-host/paths.js';
import { MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT } from '../../src/memory/session-binding.js';
import { createModuleRegistry } from '../../src/modules/registry.js';
import { CLIS, createHome, DAY, makeWorktree, message, send, type Home } from './fixture.js';

let h: Home;
beforeEach(() => { h = createHome(); });
afterEach(() => h.remove());

const RECORDED = { schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'recorded' };
const only = (status: MemoryHostStatus) => status.workspaces[0]!;

// Every event is several synced commits, and each journal has its own SQLite process.
describe('memory host', { timeout: 60_000 }, () => {
  it('should be off and write nothing where nothing is enrolled', async () => {
    const host = await h.host();
    expect(await send(host, 'a-token', message(h.root))).toMatchObject({ state: 'off', reason: 'memory-authority-refused' });
    expect(await send(host, undefined, message(h.root))).toMatchObject({ state: 'off', reason: 'memory-authority-absent' });
    expect(await host.status()).toMatchObject({ pid: process.pid, workspaces: [] });
    expect(h.files()).toEqual([]);
  });

  it('should record the turns of each CLI and keep its enrolment and position across a restart', async () => {
    await h.enrol();
    const host = await h.host();
    for (const cli of CLIS) expect(await send(host, h.token(cli), message(h.root, { cli }))).toEqual(RECORDED);
    expect(await send(host, h.token('claude'), message(h.root, { moment: 'owner-answer', text: '"Merge?" -> "Oui"' }))).toEqual(RECORDED);
    expect(await send(host, h.token('claude'), message(h.root, { moment: 'final-answer', text: 'cafe\u0301 merged' }))).toEqual(RECORDED);
    expect(only(await host.status())).toMatchObject({ recording: true, position: '7', retentionDays: 365 });
    expect(only(await host.status()).clients.map(({ recordedSinceStart }) => recordedSinceStart)).toEqual([3, 1, 1, 1, 1]);
    await host.close();
    expect(await send(host, h.token('claude'), message(h.root))).toMatchObject({ state: 'off' });

    const again = await h.host();
    expect(only(await again.status())).toMatchObject({ recording: true, position: '7' });
    expect(await send(again, h.token('codex'), message(h.root, { cli: 'codex', text: 'After the restart.' }))).toEqual(RECORDED);
    expect(only(await again.status()).position).toBe('8');
  });

  it('should answer a hook that ran twice with duplicate, and record the same words said again later', async () => {
    await h.enrol();
    let host = await h.host();
    const claude = h.token('claude');
    expect(await send(host, claude, message(h.root, { text: 'OK' }))).toEqual(RECORDED);
    await host.close();
    host = await h.host();
    expect(await send(host, claude, message(h.root, { text: 'OK' }))).toMatchObject({ state: 'duplicate' });
    expect(await send(host, claude, message(h.root, { text: 'OK', moment: 'final-answer' }))).toEqual(RECORDED);
    expect(await send(host, claude, message(h.root, { text: 'OK' }))).toEqual(RECORDED);
    const burst = await Promise.all(['a', 'b', 'c'].map((text) => send(host, claude, message(h.root, { text }))));
    expect(burst).toEqual([RECORDED, RECORDED, RECORDED]);
    expect(only(await host.status()).position).toBe('6');
  });

  it('should refuse a second host on the same state and let it start after the first one stops', async () => {
    await h.enrol();
    const first = await h.host();
    await expect(h.host()).rejects.toMatchObject({ code: 'memory-store-busy' });
    expect(await send(first, h.token('claude'), message(h.root)), 'the first one still works').toEqual(RECORDED);
    await first.close();
    expect(only(await (await h.host()).status()).position).toBe('1');
  });

  it('should refuse a revoked CLI at once while the others still work, then accept it when it is enrolled again', async () => {
    await h.enrol();
    const host = await h.host();
    const old = h.token('agy');
    revokeClient({ cli: 'agy' }, h);
    expect(await send(host, old, message(h.root, { cli: 'agy' }))).toMatchObject({ state: 'off', reason: 'memory-authority-refused' });
    for (const cli of ['claude', 'codex', 'muse', 'vibe']) expect(await send(host, h.token(cli), message(h.root, { cli }))).toEqual(RECORDED);
    await h.enrol({ clients: [{ cli: 'agy' }] });
    expect(await send(host, old, message(h.root, { cli: 'agy' }))).toMatchObject({ state: 'off', reason: 'memory-authority-refused' });
    expect(await send(host, h.token('agy'), message(h.root, { cli: 'agy' }))).toEqual(RECORDED);
    expect(only(await host.status()).clients.map(({ access }) => access)).toEqual(CLIS.map(() => 'active'));
  });

  it('should refuse the token of another CLI, an expired mandate and a folder that is not enrolled, without a write', async () => {
    await h.enrol();
    const host = await h.host();
    const nested = makeWorktree(join(h.root, 'tmp', 'lane'));
    expect(await send(host, h.token('claude'), message(h.root, { cli: 'codex' }))).toMatchObject({ state: 'off', reason: 'memory-authority-refused' });
    expect(await send(host, h.token('claude'), message(nested))).toMatchObject({ state: 'off', reason: 'memory-enrollment-absent' });
    expect(await send(host, h.token('claude'), { ...message(h.root), extra: 1 })).toMatchObject({ state: 'degraded', reason: 'memory-message-invalid' });
    h.time.now = new Date(h.time.now.getTime() + 365 * DAY);
    expect(await send(host, h.token('claude'), message(h.root))).toMatchObject({ state: 'off', reason: 'memory-mandate-expired' });
    expect(only(await host.status())).toMatchObject({ position: '0', clients: CLIS.map((cli) => ({ cli, access: 'expired' })) });
  });

  it('should stop at once on disable, audit both decisions, and find the journal again after a new enrolment', async () => {
    await h.enrol();
    const calls: MemoryRecallCall[] = [];
    const host = await h.host({ recall: async (call) => { calls.push(call); return undefined; } });
    expect(await send(host, h.token('claude'), message(h.root))).toEqual(RECORDED);
    await send(host, h.token('claude'), message(h.root, { moment: 'start' }));
    disableWorkspace({}, h);
    for (const moment of ['owner-text', 'start'] as const) {
      expect(await send(host, h.token('claude'), message(h.root, { moment }))).toMatchObject({ state: 'off', reason: 'memory-enrollment-absent' });
    }
    expect(calls).toHaveLength(1);
    expect((await calls[0]!.service.enrollment.audit()).map(({ enrolled, reasonRef }) => [enrolled, reasonRef]))
      .toEqual([[true, 'owner-terminal:enrol'], [false, 'operator:disable']]);
    expect(only(await host.status())).toMatchObject({ recording: false, position: '1' });
    await h.enrol();
    expect(await send(host, h.token('claude'), message(h.root, { text: 'Back.' }))).toEqual(RECORDED);
    expect(only(await host.status()).position).toBe('2');
  });

  it('should refuse a text that still holds a known secret, and apply the masking it is given', async () => {
    await h.enrol();
    const secret = `ghp_${'A'.repeat(36)}`;
    let host = await h.host();
    expect(await send(host, h.token('claude'), message(h.root, { text: `use ${secret}` }))).toMatchObject({ state: 'degraded', reason: 'memory-text-refused' });
    expect(only(await host.status()).position).toBe('0');
    await host.close();
    host = await h.host({ screenText: (text) => text.replace(secret, '[masked]') });
    expect(await send(host, h.token('claude'), message(h.root, { text: `use ${secret}` }))).toEqual(RECORDED);
    await host.close();
    for (const file of h.files()) expect(readFileSync(file).includes(secret), file).toBe(false);
  });

  it('should keep the journal private, without a native id, a folder or a token in it', async () => {
    const workspaceId = await h.enrol();
    const host = await h.host();
    await send(host, h.token('claude'), message(h.root, { sessionId: 'native-id-777' }));
    for (const file of h.files()) expect(statSync(file).mode & 0o077, file).toBe(0);
    await host.close();
    const journal = readFileSync(memoryStatePaths(h.stateDir).databaseFile(workspaceId));
    expect(journal.includes('Merge the memory lot.')).toBe(true);
    for (const hidden of ['native-id-777', h.root, h.token('claude')]) expect(journal.includes(hidden)).toBe(false);
  });

  it('should give the recall its verified caller, and references only until the owner shares the text', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }] });
    await h.enrol({ clients: [{ cli: 'codex' }, { cli: 'opencode', provider: 'anthropic' }, { cli: 'later-cli' }], shareText: true });
    const calls: MemoryRecallCall[] = [];
    const host = await h.host({ recall: async (call) => { calls.push(call); return 'block'; } });
    for (const cli of ['claude', 'codex', 'opencode', 'later-cli']) {
      expect(await send(host, h.token(cli), message(h.root, { cli, moment: 'start' }))).toMatchObject({ state: 'duplicate', block: 'block' });
    }
    expect(calls.map(({ readerFacts }) => readerFacts.readerContentAuthorized && readerFacts.readerModelRef)).toEqual([false, 'openai:undeclared', 'anthropic:undeclared', false]);
    expect(new Set(calls.map(({ session }) => session.derivedWorktreeId)).size, 'one worktree for every CLI').toBe(1);
    for (const right of [MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT]) {
      expect(await calls[0]!.service.authorize(calls[0]!.authority, right)).toMatchObject({ role: 'CONDUCTOR', instance: 'memory:claude' });
    }
    expect(only(await host.status()).position, 'a start writes no event').toBe('0');
    expect(await send(host, h.token('claude'), message(h.root, { moment: 'end' }))).toEqual({ ...RECORDED, state: 'duplicate', reason: 'memory-nothing-to-record' });
  });

  it('should drop a block that is too long and survive a recall that fails', async () => {
    await h.enrol();
    let block = 'é'.repeat(3_750);
    const host = await h.host({ recall: async () => { if (block === '') throw new Error('private detail'); return block; } });
    const start = () => send(host, h.token('claude'), message(h.root, { moment: 'compacted' }));
    expect(await start()).toMatchObject({ state: 'duplicate', block });
    block += 'a';
    expect(await start()).toEqual({ ...RECORDED, state: 'degraded', reason: 'memory-recall-unavailable' });
    block = '';
    expect(JSON.stringify(await start())).not.toContain('private detail');
  });

  it('should degrade, never open, on a state that is not private or is damaged', async () => {
    await h.enrol();
    const host = await h.host();
    const claude = h.token('claude');
    const { enrolmentFile } = memoryStatePaths(h.stateDir);
    chmodSync(enrolmentFile, 0o644);
    expect(await send(host, claude, message(h.root))).toMatchObject({ state: 'degraded', reason: 'memory-state-unsafe' });
    chmodSync(enrolmentFile, 0o600);
    writeFileSync(enrolmentFile, '{"schemaVersion":"sentropic.memory-enrolment/v1","workspaces":[{}]}');
    expect(await send(host, claude, message(h.root))).toMatchObject({ state: 'degraded', reason: 'memory-enrolment-invalid' });
    await expect(h.host()).rejects.toMatchObject({ code: 'memory-enrolment-invalid' });
  });

  it('should live inside the service that registers it: its transport, its lifecycle, no listener of its own', async () => {
    const workspaceId = await h.enrol();
    let handler: ((request: MemoryHostRequest) => Promise<unknown>) | undefined;
    const stops: (() => Promise<void>)[] = [];
    const options = { stateDir: h.stateDir, clock: h.clock, journalEntryId: (moment: string, id: string) => `${moment}/${id}` };
    await registerMemoryHost({ ...options, transport: { mount: (mounted) => { handler = mounted; return () => { handler = undefined; }; } },
      lifecycle: { onStop: (stop) => { stops.push(stop); } } });
    expect(await handler!({ operation: 'hook', token: h.token('claude'), message: message(h.root) })).toEqual(RECORDED);
    expect(await handler!({ operation: 'status' })).toMatchObject({ workspaces: [{ workspaceId, position: '1' }] });
    for (const stop of stops) await stop();
    expect(handler).toBeUndefined();
    // Stopped means released: another service can take the journal. A mount that fails releases it too.
    await expect(registerMemoryHost({ ...options, transport: { mount: () => { throw new Error('refused'); } }, lifecycle: { onStop: () => undefined } })).rejects.toThrow('refused');
    await h.host();
    expect(existsSync(memoryStatePaths(h.stateDir).databaseFile(workspaceId))).toBe(true);
  });

  it('should keep recording, and stop in time, while a recall never answers', async () => {
    await h.enrol();
    const signals: AbortSignal[] = [];
    const hang = (call: MemoryRecallCall) => { signals.push(call.signal); return new Promise<never>(() => undefined); };
    const host = await h.host({ recall: hang, recallTimeoutMs: 60_000 });
    const pending = send(host, h.token('claude'), message(h.root, { moment: 'start' }));
    expect(await send(host, h.token('claude'), message(h.root))).toEqual(RECORDED);
    expect(only(await host.status()).position).toBe('1');
    await host.close();
    expect(await pending).toMatchObject({ state: 'degraded', reason: 'memory-recall-unavailable' });
    expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
    const again = await h.host({ recall: hang, recallTimeoutMs: 20 });
    expect(await send(again, h.token('claude'), message(h.root, { moment: 'compacted' }))).toMatchObject({ state: 'degraded', reason: 'memory-recall-unavailable' });
    expect(signals[1]!.aborted).toBe(true);
  });

  it('should call a recall that gives no block a failure, not an empty memory', async () => {
    await h.enrol();
    for (const recall of [async () => undefined, async () => '']) {
      const host = await h.host({ recall });
      expect(await send(host, h.token('claude'), message(h.root, { moment: 'start' }))).toMatchObject({ state: 'degraded', reason: 'memory-recall-unavailable' });
      await host.close();
    }
    const without = await h.host();
    expect(await send(without, h.token('claude'), message(h.root, { moment: 'start' }))).toMatchObject({ state: 'duplicate', reason: 'memory-nothing-to-record' });
  });

  it('should write the messages already received when it stops, and refuse the next ones', async () => {
    await h.enrol();
    const host = await h.host();
    const waiting = ['one', 'two', 'three'].map((text) => send(host, h.token('claude'), message(h.root, { text })));
    const closing = host.close();
    expect(await send(host, h.token('claude'), message(h.root, { text: 'late' }))).toMatchObject({ state: 'off', reason: 'memory-service-unavailable' });
    expect(await Promise.all(waiting)).toEqual([RECORDED, RECORDED, RECORDED]);
    await closing;
    expect(only(await (await h.host()).status()).position).toBe('3');
  });

  it('should write once a message received while the journal opens, even when the service stops then', async () => {
    const registry = createModuleRegistry();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const modules = { ...registry, load: async (id: Parameters<typeof registry.load>[0]) => { await held; return registry.load(id); } };
    const host = await h.host({ modules });
    await h.enrol(); // after the start: the first message opens the journal
    const text = 'Said while opening.';
    const received = send(host, h.token('claude'), message(h.root, { text }));
    const closing = host.close();
    expect(await send(host, h.token('claude'), message(h.root, { text: 'late' }))).toMatchObject({ state: 'off' });
    release();
    expect(await received).toEqual(RECORDED);
    await closing;
    const again = await h.host();
    expect(await send(again, h.token('claude'), message(h.root, { text }))).toMatchObject({ state: 'duplicate' });
    expect(only(await again.status()).position).toBe('1');
  });

  it('should give no block after a stop or a revocation that came while the recall waited its turn', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }, { cli: 'codex' }], shareText: true });
    const calls: string[] = [];
    const host = await h.host({ recall: async ({ cli }) => { calls.push(cli); return 'block'; } });
    const queued = (cli: string) => [send(host, h.token(cli), message(h.root, { cli })), send(host, h.token(cli), message(h.root, { cli, moment: 'start' }))];
    const codex = queued('codex');
    revokeClient({ cli: 'codex' }, h);
    expect((await Promise.all(codex))[1]).toEqual({ ...RECORDED, state: 'off', reason: 'memory-authority-refused' });
    const claude = queued('claude');
    disableWorkspace({}, h);
    expect(await Promise.all(claude)).toEqual([RECORDED, { ...RECORDED, state: 'off', reason: 'memory-enrollment-absent' }]);
    expect(calls).toEqual([]);
  });

  it('should not deliver a block when the owner closes the access while the recall runs', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }, { cli: 'codex' }, { cli: 'agy' }], shareText: true });
    let act = () => undefined as unknown;
    const host = await h.host({ recall: async () => { act(); return 'block'; } });
    const start = (cli: string) => send(host, h.token(cli), message(h.root, { cli, moment: 'start' }));
    expect(await start('codex')).toMatchObject({ block: 'block' });
    act = () => revokeClient({ cli: 'codex' }, h);
    expect(await start('codex')).toEqual({ ...RECORDED, state: 'off', reason: 'memory-authority-refused' });
    act = () => revokeClient({ cli: 'agy' }, h);
    expect(await start('claude'), 'the sharing record changed').toEqual({ ...RECORDED, state: 'degraded', reason: 'memory-recall-unavailable' });
    act = () => disableWorkspace({}, h);
    expect(await start('claude')).toEqual({ ...RECORDED, state: 'off', reason: 'memory-enrollment-absent' });
  });

  it('should refuse the token of one workspace in the folder of another', async () => {
    const first = await h.enrol();
    const other = makeWorktree(join(h.home, 'src', 'Other'));
    const second = await h.enrol({ workspace: other });
    const host = await h.host();
    expect(await send(host, h.token('claude', first), message(other))).toMatchObject({ state: 'off', reason: 'memory-enrollment-absent' });
    expect(await send(host, h.token('claude', second), message(other))).toEqual(RECORDED);
    expect((await host.status()).workspaces.map(({ position }) => position)).toEqual(['0', '1']);
  });

  it('should record an older message sent again after a newer one: only the last event is recognised', async () => {
    await h.enrol();
    const host = await h.host();
    for (const text of ['one', 'two', 'one']) expect(await send(host, h.token('claude'), message(h.root, { text }))).toEqual(RECORDED);
    expect(only(await host.status()).position).toBe('3');
  });

  it('should look for secrets in the text as it is stored', async () => {
    await h.enrol();
    const seen: string[] = [];
    const host = await h.host({ screenText: (text) => { seen.push(text); return text; } });
    expect(await send(host, h.token('claude'), message(h.root, { text: 'cafe\u0301 \ud800' }))).toEqual(RECORDED);
    expect(seen).toEqual(['caf\u00e9 \ufffd']);
  });

  it('should not start on a missing pseudonym key, and reject a status over a damaged state with a code', async () => {
    const workspaceId = await h.enrol();
    const host = await h.host();
    const { enrolmentFile, pseudonymKeyFile } = memoryStatePaths(h.stateDir);
    const enrolment = readFileSync(enrolmentFile, 'utf8');
    writeFileSync(enrolmentFile, '{}');
    await expect(host.handle({ operation: 'status' })).rejects.toMatchObject({ code: 'memory-enrolment-invalid' });
    writeFileSync(enrolmentFile, enrolment);
    await host.close();
    writeFileSync(pseudonymKeyFile(workspaceId), '');
    await expect(h.host()).rejects.toThrow('pseudonym key');
  });
});
