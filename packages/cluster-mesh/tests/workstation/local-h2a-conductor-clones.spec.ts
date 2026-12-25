import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conductorSeatActors, fixtureCommit } from './fixtures/conductor-seat-store.js';
import { grantConductorSeat, revokeConductorSeat } from '../../src/workstation/local/h2a/runtime/governance/operator-seat-grant.js';
import { reconcileDeadConductorClaim } from '../../src/workstation/local/h2a/runtime/governance/reconcile.js';
import { resolveSeatWorkspace } from '../../src/workstation/local/h2a/runtime/governance/seat-conductor.js';
import { authorizeMcpVibeDelegation, hasCloserConductor } from '../../src/workstation/local/h2a/runtime/governance/vibe-delegation.js';
import { durableWorkspaceId } from '../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import { handleConductor, handleConductorAsync, handleConductorClaim, handleConductorLaunch,
  handleConductorLaunchCheck, handleConductorLaunchCheckAsync } from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { createMcpServer, type McpServer } from '../../src/workstation/local/h2a/runtime/mcp/server.js';

// The disposable test image has no machine id.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, default: fs, readFileSync: (path: string, ...rest: []) =>
    path === '/etc/machine-id' || path === '/var/lib/dbus/machine-id' ? 'c4'.repeat(16) : fs.readFileSync(path, ...rest) };
});

const tmp = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp');
const servers: McpServer[] = [];
let scratch: string;
beforeEach(() => {
  mkdirSync(tmp, { recursive: true });
  scratch = mkdtempSync(join(tmp, 'conductor-clones-'));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR', 'H2A_ROOT', 'TRACK_ROOT']) {
    const path = join(scratch, key);
    mkdirSync(path, { mode: 0o700 });
    vi.stubEnv(key, path);
  }
});
afterEach(() => {
  for (const server of servers.splice(0)) server.sessions.closeAll();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

const refused = /requires a live conductor or swarm/;
const ambiguous = { conductor: null, reason: 'claim-clone-ambiguous' };
function fixture() {
  const { dir, root, grantor, repos, agents: [a, b] } = conductorSeatActors(scratch, 2);
  const [{ path: main, id: workspaceId }, { path: copy, id }] = repos;
  expect(id).toMatch(/^ws:[a-f0-9]{64}$/);
  expect(id).toBe(workspaceId);
  const journal = () => readFileSync(join(root, 'governance', 'conductor-claims.jsonl'), 'utf8');
  const grant = (agent: typeof a, workspacePath: string) =>
    grantConductorSeat({ root, grantor, instance: agent.instance, workspacePath, reason: 'fixture', env: {} });
  function open(agent: typeof a, path: string, mode = 'direct', id = durableWorkspaceId(path)!) {
    const { instance } = agent;
    const sessionId = `sess:${instance}`;
    const ready = { state: 'identity_ready', instance, sessionId, signingAvailable: true, attemptId: 'fixture' } as const;
    const invoke = (fn: () => unknown) => fn();
    const server = createMcpServer({
      root, workspaceRoot: path, sendContext: agent, sessions: { autoHeartbeat: false },
      identity: { status: () => ready, retry: () => false } as never,
      participant: mode === 'direct' ? undefined : { call: invoke, ...(mode === 'read' ? { read: invoke } : {}) } as never,
    });
    servers.push(server);
    const row = server.sessions.open({
      instance, sessionId, pid: process.pid, workspace: { id, path, host: 'claude', label: 'fixture' },
      launchContext: { cwd: path, command: 'fixture', tmux: { session: instance, pane: '%1' } },
    });
    return {
      row, close: () => server.sessions.closeAll(),
      query: (target = id, workspacePath?: string) => server.callTool('h2a_conductor', { workspaceId: target, workspacePath }),
      delegate: (target: string, lane = target) => () => authorizeMcpVibeDelegation(root, lane, target,
        { delegatorInstance: instance, delegatorTmuxSession: instance }),
    };
  }
  return { dir, root, grantor, a, b, main, copy, workspaceId, journal, grant, open };
}

describe.skipIf(process.platform !== 'linux')('one conductor per local clone', () => {
  for (const first of ['A', 'B']) {
    it(`keeps A's grant local with both sessions open (${first} first)`, async () => {
      const { root, a, b, main, copy, workspaceId, open, grant, journal } = fixture();
      const earlier = first === 'B' ? open(b, copy) : undefined;
      const holder = open(a, main);
      grant(a, main);
      const bytes = journal();
      const other = earlier ?? open(b, copy);
      expect(handleConductor(root, { workspaceId })).toMatchObject(ambiguous);
      expect(holder.delegate(main)).not.toThrow();
      expect(other.delegate(copy)).toThrow(refused);
      expect(await holder.query()).toMatchObject({ conductor: a.instance, assurance: 'operator-grant' });
      expect(await other.query()).toMatchObject({ conductor: null, candidates: [{ instance: b.instance }] });
      other.close();
      expect(holder.delegate(main)).not.toThrow();
      expect(await holder.query()).toMatchObject({ conductor: a.instance });
      expect(journal()).toBe(bytes);
    });

    it(`ignores the journal of closed clone ${first} when checking the survivor`, async () => {
      const { root, a, b, main, copy, workspaceId, open, grant, journal } = fixture();
      const left = open(a, main), right = open(b, copy);
      grant(a, main);
      grant(b, copy);
      const bytes = journal();
      const [closed, live, path, agent] = first === 'A' ? [left, right, copy, b] as const : [right, left, main, a] as const;
      closed.close();
      expect(handleConductor(root, { workspaceId })).toMatchObject(ambiguous);
      expect(live.delegate(path)).not.toThrow();
      expect(await live.query()).toMatchObject({ conductor: agent.instance });
      expect(journal()).toBe(bytes);
    });
  }
});

describe.skipIf(process.platform !== 'linux')('delegation boundaries', () => {
  for (const occupied of [false, true]) {
    it(`refuses the enclosing clone when the nested seat is ${occupied ? 'occupied' : 'vacant'}`, () => {
      const { a, b, main, copy, grantor, grant, open } = fixture();
      const nested = join(main, 'nested');
      renameSync(copy, nested);
      const outer = open(a, main), control = open(grantor, main);
      grant(a, main);
      if (occupied) {
        open(b, nested);
        grant(b, nested);
      }
      expect(outer.delegate(nested)).toThrow(refused);
      expect(control.delegate(nested)).toThrow(refused);
      expect(outer.delegate(main)).not.toThrow();
      expect(control.delegate(main)).not.toThrow();
    });
  }

  it('allows the conductor of a distinct ancestor repository despite its other live copy', () => {
    const { a, b, main, copy, open, grant } = fixture();
    const nested = join(main, 'different');
    mkdirSync(nested);
    fixtureCommit(nested, 'another history');
    const ancestor = open(a, main);
    grant(a, main);
    open(b, copy);
    expect(ancestor.delegate(nested)).not.toThrow();
  });

  it('checks each nearer clone even after a vacant one with the same id and respects the proof directory', () => {
    const { root, dir, main, copy, open, grant, a, b, grantor } = fixture();
    fixtureCommit(dir, 'unrelated ancestor');
    const nested = join(main, 'nested');
    renameSync(copy, nested);
    const ancestor = open(grantor, dir), outer = open(a, main), inner = open(b, nested);
    grant(b, nested);
    const live = [outer.row, inner.row];
    expect(hasCloserConductor(root, live, dir, nested, grantor.instance)).toBe(true);
    expect(ancestor.delegate(nested)).toThrow(refused);
    const scope = { gitCommonDir: join(nested, '.git'), now: Date.now() };
    expect(hasCloserConductor(root, live, main, nested, b.instance, scope)).toBe(false);
    expect(hasCloserConductor(root, live, main, nested, b.instance, { ...scope, gitCommonDir: join(main, '.git') })).toBe(true);
  });

  it('blocks an ancestor when the nearer grant no longer matches a live holder', () => {
    const { dir, root, main, a, b, grantor, open, grant } = fixture();
    fixtureCommit(dir, 'unrelated ancestor');
    const ancestor = open(grantor, dir), holder = open(a, main);
    grant(a, main);
    holder.close();
    open(b, main);
    expect(handleConductor(root, { workspacePath: main })).toMatchObject({ reason: 'operator-grant-binding-mismatch' });
    expect(ancestor.delegate(main)).toThrow(refused);
  });

  it('keeps the root eligible when a second caller opens a subfolder of the same clone', async () => {
    const { main, a, b, open, grant } = fixture();
    const sub = join(main, 'src');
    mkdirSync(sub);
    const holder = open(a, main);
    grant(a, main);
    const reader = open(b, sub);
    expect(holder.delegate(main)).not.toThrow();
    expect(reader.delegate(main, sub)).toThrow(refused);
    expect(await reader.query()).toMatchObject({ conductor: a.instance, candidates: [{ instance: a.instance }] });
  });

  for (const linked of [false, true]) {
    it(`never elects the grantee from a ${linked ? 'linked worktree' : 'subfolder'}`, async () => {
      const { root, dir, main, a, open, grant, grantor, workspaceId } = fixture();
      const sub = join(main, 'src'), lane = linked ? join(dir, 'lane') : sub;
      mkdirSync(sub);
      if (linked) execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '--detach', lane, 'HEAD']);
      const holder = open(a, main);
      grant(a, main);
      holder.close();
      const moved = open(a, lane);
      expect(moved.delegate(main, lane)).toThrow(refused);
      expect(open(grantor, lane).delegate(main, lane)).not.toThrow();
      expect(await moved.query()).toMatchObject({ conductor: null, candidates: [] });
      expect(handleConductor(root, { workspacePath: sub })).toMatchObject({
        conductor: null, candidates: [], reason: 'operator-grant-binding-mismatch',
      });
      if (linked) {
        expect(moved.row.workspace!.id).not.toBe(workspaceId);
        expect(await moved.query()).toEqual(handleConductor(root, { workspaceId: moved.row.workspace!.id }));
        expect(handleConductor(root, { workspacePath: lane })).toMatchObject(ambiguous);
      }
    });
  }
});

describe.skipIf(process.platform !== 'linux')('conductor queries and writes', () => {
  for (const mode of ['direct', 'read', 'call']) {
    it(`scopes only the verified caller's own bare id (${mode})`, async () => {
      const { root, dir, a, b, main, copy, workspaceId, open, grant, grantor } = fixture();
      const foreign = join(dir, 'different');
      mkdirSync(foreign);
      fixtureCommit(foreign, 'different history');
      const caller = open(a, main, mode);
      grant(a, main);
      open(b, copy);
      const third = open(grantor, foreign);
      expect(await caller.query(workspaceId.toUpperCase())).toMatchObject({ conductor: a.instance });
      expect(await caller.query(workspaceId, copy)).toMatchObject({ conductor: null, candidates: [{ instance: b.instance }] });
      expect(await caller.query(third.row.workspace!.id)).toMatchObject({ candidates: [{ instance: grantor.instance }] });
      third.close();
      const wrongId = `ws:${'f'.repeat(64)}`;
      const mismatched = open(grantor, foreign, mode, wrongId);
      const bare = handleConductor(root, { workspaceId: wrongId });
      expect(bare).not.toHaveProperty('reason');
      expect(await mismatched.query()).toEqual(bare);
      expect(await mismatched.query(wrongId, foreign)).toMatchObject(ambiguous);
      caller.close();
      expect(await caller.query()).toMatchObject(ambiguous);
    });
  }

  it('routes sync and async subfolder reads to the main root', async () => {
    const { root, a, main, open, grant } = fixture();
    const workspacePath = join(main, 'sub');
    mkdirSync(workspacePath);
    open(a, main);
    grant(a, main);
    expect(handleConductor(root, { workspacePath })).toMatchObject({ conductor: a.instance });
    expect(await handleConductorAsync(root, { workspacePath })).toMatchObject({ conductor: a.instance });
  });

  it('refuses subfolder writes before any journal change', () => {
    const { root, a, main, workspaceId, open, grant, grantor, journal } = fixture();
    const workspacePath = join(main, 'sub');
    mkdirSync(workspacePath);
    open(a, main);
    const { grantId } = grant(a, main);
    const bytes = journal();
    const args = { workspacePath, instance: a.instance };
    expect(handleConductorClaim(root, args, { env: {} })).toMatchObject({ error: expect.stringContaining('trust-not-main-root') });
    expect(() => resolveSeatWorkspace({ root, workspacePath })).toThrow('trust-not-main-root');
    expect(() => grant(a, workspacePath)).toThrow('trust-not-main-root');
    expect(() => revokeConductorSeat({ root, grantor, grantId, workspacePath, reason: 'fixture', env: {} }))
      .toThrow('trust-not-main-root');
    expect(reconcileDeadConductorClaim({ root, ...args, workspaceId, actor: 'operator' }))
      .toEqual({ released: false, error: 'trust-not-main-root' });
    expect(journal()).toBe(bytes);
  });

  const runTrackActivity = () => ({ pending: 1, stalled: [{ id: 'blocked' }] });

  it('keeps the clone through both launch checks and emission', async () => {
    const { root, dir, a, b, main, copy, open, grant } = fixture();
    const workspacePath = join(main, 'src');
    mkdirSync(workspacePath);
    open(a, main);
    open(b, copy);
    grant(a, main);
    writeFileSync(join(dir, 'track'), `#!/bin/sh\necho '${JSON.stringify(runTrackActivity())}'\n`, { mode: 0o700 });
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    const occupied = { trackAvailable: true, conductor: a.instance, conductorLive: true, recommendation: 'none' };
    expect(handleConductorLaunchCheck(root, { workspacePath })).toMatchObject(occupied);
    expect(await handleConductorLaunchCheckAsync(root, { workspacePath })).toMatchObject(occupied);
    expect(handleConductorLaunch(root, { workspacePath }, { runTrackActivity })).toMatchObject({ ...occupied, action: 'none' });
    expect(handleConductorLaunch(root, { workspacePath: copy }, { runTrackActivity })).toMatchObject({ action: 'would-emit' });
  });

  it('never treats bare-id ambiguity as a vacancy even with confirmation and stalled work', () => {
    const { root, a, b, main, copy, open, workspaceId } = fixture();
    open(a, main);
    open(b, copy);
    expect(handleConductorLaunch(root, { workspaceId, confirm: true }, { runTrackActivity }))
      .toMatchObject({ ...ambiguous, conductorLive: false, recommendation: 'none', action: 'none' });
  });
});
