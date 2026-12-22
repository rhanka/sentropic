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
});
