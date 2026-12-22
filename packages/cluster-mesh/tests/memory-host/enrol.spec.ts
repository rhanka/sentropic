import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enrolWorkspace, type EnrolDeps, type EnrolRequest } from '../../src/memory-host/enrol.js';
import { memoryStatePaths } from '../../src/memory-host/paths.js';
import { findRecordedWorkspace, isRecording, readEnrolment, resolveHookAccess } from '../../src/memory-host/registry.js';
import { disableWorkspace, revokeClient } from '../../src/memory-host/revoke.js';
import { accepting, CLIS, createHome, DAY, fakeTty, makeWorktree, NOW, type Home } from './fixture.js';

let h: Home;
beforeEach(() => { h = createHome(); });
afterEach(() => h.remove());

const request = (over: Partial<EnrolRequest> = {}): EnrolRequest => ({ workspace: h.root, clients: [{ cli: 'claude' }], ...over });
const enrol = (over: Partial<EnrolRequest>, deps: Partial<EnrolDeps>) =>
  enrolWorkspace(request(over), { stateDir: h.stateDir, clock: h.clock, openTty: accepting, ...deps });

describe('enrolment by the owner', () => {
  it('should write nothing without a terminal, on a wrong code, on Enter, at the end of input or on a timeout', async () => {
    const answers: [string, Partial<EnrolDeps>][] = [
      ['no-terminal', { openTty: () => { throw new Error('ENXIO'); } }],
      ['code-mismatch', { openTty: () => fakeTty(() => 'ZZZZZZ').tty }],
      ['code-mismatch', { openTty: () => fakeTty(() => 'yes').tty }],
      ['empty-or-enter', { openTty: () => fakeTty(() => '').tty }],
      ['eof', { openTty: () => fakeTty(() => null).tty }],
      ['timeout', { openTty: () => fakeTty(() => new Promise(() => undefined)).tty, timeoutMs: 20 }],
    ];
    for (const [reason, deps] of answers) {
      expect(await enrol({}, deps)).toEqual({ ok: false, reason });
      expect(() => statSync(join(h.home, 'state')), reason).toThrow(/ENOENT/);
    }
  });

  it('should show the folder, each CLI, its provider and what it receives before it asks', async () => {
    const { tty, seen } = fakeTty((_screen, code) => code);
    const outcome = await enrol({ clients: [{ cli: 'claude' }, { cli: 'opencode' }], shareText: true }, { openTty: () => tty });
    expect(outcome).toMatchObject({ ok: true, clients: ['claude', 'opencode'], expiresAt: new Date(NOW.getTime() + 365 * DAY).toISOString() });
    expect(seen.screen).toContain(h.root);
    expect(seen.screen).toContain('Kept 365 days. Access of the CLIs: 365 days.');
    expect(seen.screen).toContain('claude (provider: anthropic): receives the TEXT');
    expect(seen.screen).toContain('opencode (provider: undeclared): receives references only');
    expect(seen.screen).toContain('Run this in your own terminal, not inside a CLI session.');
    expect(seen.screen).toContain('Any program running under your account can read the recorded sessions.');
    expect(seen.screen).not.toMatch(/remote-control|VIEW AND CONTROL/);
    expect(seen.closed).toBe(true);
  });

  it('should keep tokens in 0600 files only, and no private key anywhere', async () => {
    const workspaceId = await h.enrol();
    const registry = readFileSync(memoryStatePaths(h.stateDir).enrolmentFile, 'utf8');
    for (const file of h.files()) {
      expect(statSync(file).mode & 0o777, file).toBe(0o600);
      expect(readFileSync(file, 'utf8')).not.toContain('PRIVATE KEY');
    }
    const tokens = CLIS.map((cli) => h.token(cli));
    expect(new Set(tokens).size).toBe(5);
    for (const token of tokens) expect(registry).not.toContain(token);
    expect(h.files().filter((file) => file.includes('/tokens/'))).toHaveLength(5);
    expect(workspaceId).toMatch(/^demo-project-[0-9a-f]{16}$/);
  });

  it('should refuse a folder that is not the root of a worktree, an unknown shape of CLI and a wrong duration', async () => {
    mkdirSync(join(h.root, 'packages'));
    mkdirSync(join(h.home, 'plain'));
    for (const workspace of [join(h.root, 'packages'), join(h.home, 'plain'), join(h.home, 'absent'), 'relative']) {
      expect(await enrol({ workspace }, {})).toEqual({ ok: false, reason: 'workspace-not-a-worktree' });
    }
    expect(await enrol({ workspace: makeWorktree(join(h.home, 'a\u001b[2Jb')) }, {})).toEqual({ ok: false, reason: 'workspace-not-a-worktree' });
    for (const cli of ['Claude', '../x', '', 'a'.repeat(33)]) expect(await enrol({ clients: [{ cli }] }, {})).toEqual({ ok: false, reason: 'invalid-cli' });
    expect(await enrol({ clients: [] }, {})).toEqual({ ok: false, reason: 'invalid-cli' });
    expect(await enrol({ clients: [{ cli: 'opencode', provider: 'a:b' }] }, {})).toEqual({ ok: false, reason: 'invalid-provider' });
    for (const over of [{ mandateDays: 0 }, { mandateDays: 400 }, { retentionDays: 1.5 }, { retentionDays: 366 }, { mandateDays: 30, retentionDays: 31 }, { mandateDays: 90 }]) expect(await enrol(over, {})).toEqual({ ok: false, reason: 'invalid-duration' });
    expect(h.files()).toEqual([]);
  });

  it('should refuse a state that is not private before it asks', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }] });
    chmodSync(h.stateDir, 0o755);
    let asked = false;
    await expect(enrol({}, { openTty: () => { asked = true; return accepting(); } })).rejects.toMatchObject({ code: 'memory-state-unsafe' });
    expect(asked).toBe(false);
  });

  it('should enrol the worktree itself, never a worktree nested in it', async () => {
    const workspaceId = await h.enrol({ clients: [{ cli: 'claude' }] });
    mkdirSync(join(h.root, 'packages', 'a'), { recursive: true });
    symlinkSync(h.root, join(h.home, 'link'));
    const nested = makeWorktree(join(h.root, 'tmp', 'clones', 'lane'));
    const found = (folder: string) => findRecordedWorkspace(readEnrolment(h.stateDir), folder)?.workspaceId;
    for (const folder of [h.root, join(h.root, 'packages', 'a'), join(h.home, 'link')]) expect(found(folder)).toBe(workspaceId);
    for (const folder of [nested, h.home, join(h.home, 'absent'), '.']) expect(found(folder)).toBeUndefined();
    expect(resolveHookAccess(h.stateDir, 'claude', h.root)).toEqual({ ok: true, workspaceId, token: h.token('claude') });
    expect(resolveHookAccess(h.stateDir, 'claude', nested)).toEqual({ ok: false, reason: 'memory-enrollment-absent' });
    expect(resolveHookAccess(h.stateDir, 'opencode', h.root)).toEqual({ ok: false, reason: 'memory-authority-absent' });
  });

  it('should revoke one CLI, keep the others, and give it a new token when it is enrolled again', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }, { cli: 'agy' }], shareText: true });
    const before = readEnrolment(h.stateDir).workspaces[0]!;
    const old = h.token('agy');
    expect(revokeClient({ cli: 'agy' }, h)).toMatchObject({ ok: true });
    const revoked = readEnrolment(h.stateDir).workspaces[0]!;
    expect(h.token('agy')).toBeNull();
    expect(revoked.clients.filter((client) => client.revokedAt !== undefined).map(({ cli }) => cli)).toEqual(['agy']);
    expect(revoked.content?.readers.map(({ cli }) => cli)).toEqual(['claude']);
    expect(revokeClient({ cli: 'opencode' }, h)).toEqual({ ok: false, reason: 'cli-not-enrolled' });
    await h.enrol({ clients: [{ cli: 'agy' }] });
    const again = readEnrolment(h.stateDir).workspaces[0]!;
    expect(h.token('agy')).not.toBe(old);
    expect(again.clients.filter(({ cli }) => cli !== 'agy')).toEqual(before.clients.filter(({ cli }) => cli !== 'agy'));
    expect(again.content?.readers.map(({ cli }) => cli), 'text sharing is not renewed by itself').toEqual(['claude']);
    expect(again.decisions).toEqual(before.decisions);
  });

  it('should stop the recording with a trace, and do nothing where nothing is enrolled', async () => {
    expect(disableWorkspace({}, h)).toEqual({ ok: false, reason: 'workspace-not-enrolled' });
    expect(revokeClient({ cli: 'agy' }, h)).toEqual({ ok: false, reason: 'workspace-not-enrolled' });
    expect(h.files()).toEqual([]);
    await h.enrol({ clients: [{ cli: 'claude' }] });
    expect(disableWorkspace({}, h)).toMatchObject({ ok: true });
    expect(disableWorkspace({ workspace: h.root }, h)).toMatchObject({ ok: true });
    const workspace = readEnrolment(h.stateDir).workspaces[0]!;
    expect(isRecording(workspace)).toBe(false);
    expect(workspace.decisions.map(({ enrolled, reasonRef }) => [enrolled, reasonRef])).toEqual([[true, 'owner-terminal:enrol'], [false, 'operator:disable']]);
    expect(resolveHookAccess(h.stateDir, 'claude', h.root)).toEqual({ ok: false, reason: 'memory-enrollment-absent' });
  });

  it('should show on a later enrolment every CLI that keeps its access or its right to the text', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }, { cli: 'codex' }, { cli: 'vibe' }], shareText: true });
    await h.enrol({ clients: [{ cli: 'muse' }] });
    revokeClient({ cli: 'vibe' }, h);
    const until = new Date(NOW.getTime() + 365 * DAY).toISOString();
    h.time.now = new Date(NOW.getTime() + 100 * DAY);
    const { tty, seen } = fakeTty(() => '');
    await enrol({ clients: [{ cli: 'agy' }, { cli: 'claude' }] }, { openTty: () => tty });
    expect(seen.screen).toContain('agy (provider: google): receives references only');
    expect(seen.screen, 'enrolled again without sharing').toContain('claude (provider: anthropic): receives references only');
    expect(seen.screen).toContain(`codex (kept, access ends ${until}, provider: openai): receives the TEXT`);
    expect(seen.screen).toContain(`muse (kept, access ends ${until}): receives references only`);
    expect(seen.screen, 'revoked').not.toContain('vibe');
  });

  it('should refuse when what it showed changed while the owner was reading', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }] });
    const reading = fakeTty(async (_screen, code) => { await h.enrol({ clients: [{ cli: 'codex' }], shareText: true }); return code; });
    expect(await enrol({ clients: [{ cli: 'agy' }] }, { openTty: () => reading.tty })).toEqual({ ok: false, reason: 'enrolment-changed' });
    expect(readEnrolment(h.stateDir).workspaces[0]!.clients.map(({ cli }) => cli)).toEqual(['claude', 'codex']);
  });

  it('should ask for the workspace when two are enrolled, and leave the other one alone', async () => {
    const first = await h.enrol({ clients: [{ cli: 'agy' }] });
    const second = await h.enrol({ clients: [{ cli: 'agy' }], workspace: makeWorktree(join(h.home, 'src', 'Other')) });
    expect(revokeClient({ cli: 'agy' }, h)).toEqual({ ok: false, reason: 'workspace-not-enrolled' });
    expect(disableWorkspace({}, h)).toEqual({ ok: false, reason: 'workspace-not-enrolled' });
    expect(revokeClient({ cli: 'agy', workspace: second }, h)).toEqual({ ok: true, workspaceId: second });
    expect(disableWorkspace({ workspace: second }, h)).toEqual({ ok: true, workspaceId: second });
    const state = readEnrolment(h.stateDir).workspaces.find(({ workspaceId }) => workspaceId === first)!;
    expect(isRecording(state)).toBe(true);
    expect(state.clients.every(({ revokedAt }) => revokedAt === undefined)).toBe(true);
    expect(h.token('agy', first)).toMatch(/^[\w-]{43}$/);
  });

  it('should refuse an enrolment file that names something twice or out of its folder', async () => {
    await h.enrol({ clients: [{ cli: 'claude' }, { cli: 'agy' }] });
    await h.enrol({ clients: [{ cli: 'claude' }, { cli: 'agy' }], workspace: makeWorktree(join(h.home, 'src', 'Other')) });
    const { enrolmentFile } = memoryStatePaths(h.stateDir);
    const good = readFileSync(enrolmentFile, 'utf8');
    type Entry = Record<string, unknown> & { clients: Record<string, unknown>[] };
    const damages: [string, (a: Entry, b: Entry) => void][] = [
      ['workspaceId', (a, b) => { b.workspaceId = a.workspaceId; }], ['root', (a, b) => { b.root = a.root; }],
      ['cli', (a) => { a.clients[1]!.cli = a.clients[0]!.cli; }], ['kid', (a, b) => { b.clients[0]!.kid = a.clients[0]!.kid; }],
      ['token', (a, b) => { b.clients[0]!.tokenSha256 = a.clients[0]!.tokenSha256; }],
      ['segment', (a) => { a.workspaceId = '../out'; }], ['retention', (a) => { a.retentionDays = 366; }],
    ];
    for (const [name, damage] of damages) {
      const value = JSON.parse(good) as { workspaces: [Entry, Entry] };
      damage(...value.workspaces);
      writeFileSync(enrolmentFile, JSON.stringify(value));
      expect(() => readEnrolment(h.stateDir), name).toThrow(expect.objectContaining({ code: 'memory-enrolment-invalid' }));
    }
  });
});
