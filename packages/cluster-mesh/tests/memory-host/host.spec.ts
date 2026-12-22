import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { disableWorkspace, revokeClient } from '../../src/memory-host/revoke.js';
import { registerMemoryHost } from '../../src/memory-host/host.js';
import type { MemoryHostRequest, MemoryHostStatus, MemoryRecallCall } from '../../src/memory-host/host-contract.js';
import { memoryStatePaths } from '../../src/memory-host/paths.js';
import { MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT } from '../../src/memory/session-binding.js';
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
});
