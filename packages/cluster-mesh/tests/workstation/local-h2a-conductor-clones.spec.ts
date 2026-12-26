import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { conductorSeatActors, fixtureCommit } from './fixtures/conductor-seat-store.js';
import { switchAgent } from '../../src/workstation/local/h2a/runtime/agent-switch.js';
import { recordStop } from '../../src/workstation/local/h2a/runtime/drumbeat/registry.js';
import { drumbeatTick } from '../../src/workstation/local/h2a/runtime/drumbeat/watch.js';
import { auditTempUsage } from '../../src/workstation/local/h2a/runtime/temp-audit.js';
import { canonicalWorkPath, isSystemTempPath } from '../../src/workstation/local/h2a/runtime/scoped-temp.mjs';
import { observeProcess } from '../../src/workstation/local/h2a/runtime/handover/admission.js';
import { writePresence } from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { captureLegacyClaimCutoff, grantConductorSeat, revokeConductorSeat } from '../../src/workstation/local/h2a/runtime/governance/operator-seat-grant.js';
import { reconcileDeadConductorClaim } from '../../src/workstation/local/h2a/runtime/governance/reconcile.js';
import { resolveSeatWorkspace, transferConductorSeat } from '../../src/workstation/local/h2a/runtime/governance/seat-conductor.js';
import { localStorePaths, presenceFile } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { authorizeMcpVibeDelegation, hasCloserConductor } from '../../src/workstation/local/h2a/runtime/governance/vibe-delegation.js';
import { durableWorkspaceId, legacyPathWorkspaceId } from '../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import { checkConductorClaim, handleConductor, handleConductorAsync, handleConductorClaim, handleConductorLaunch,
  handleConductorLaunchCheck, handleConductorLaunchCheckAsync } from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { createMcpServer, type McpServer } from '../../src/workstation/local/h2a/runtime/mcp/server.js';

// The disposable test image has no machine id.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, default: fs,
    // Sandboxes may mount an empty /tmp/.git even above non-repository fixtures.
    lstatSync: (path: string, options?: { throwIfNoEntry: false }) =>
      path === '/tmp/.git' && options?.throwIfNoEntry === false ? undefined : fs.lstatSync(path, options),
    readFileSync: (path: string, ...rest: []) =>
    path === '/etc/machine-id' || path === '/var/lib/dbus/machine-id' ? 'c4'.repeat(16) : fs.readFileSync(path, ...rest) };
});

const tmp = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp');
const cache = join(homedir(), '.cache');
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
// Only the audit needs a non-system-temp store. Other tests run executables that /dev/shm may forbid.
function auditScratch() {
  if (!isSystemTempPath(canonicalWorkPath(scratch))) return scratch;
  for (const parent of ['/dev/shm', cache]) {
    if (isSystemTempPath(canonicalWorkPath(parent))) continue;
    try {
      if (parent === cache) mkdirSync(parent, { recursive: true });
      const dir = mkdtempSync(join(parent, 'conductor-audit-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    } catch { /* try the next writable parent */ }
  }
  throw new Error('no writable directory outside the host temp dir');
}

function fixture(count = 2, base = scratch) {
  const { dir, root, grantor, repos, agents: [a, b, c] } = conductorSeatActors(base, count);
  const [{ path: main, id: workspaceId }, { path: copy, id }] = repos;
  expect(id).toMatch(/^ws:[a-f0-9]{64}$/);
  expect(id).toBe(workspaceId);
  const journal = () => readFileSync(join(root, 'governance', 'conductor-claims.jsonl'), 'utf8');
  const grant = (agent: typeof a, workspacePath: string) =>
    grantConductorSeat({ root, grantor, instance: agent.instance, workspacePath, reason: 'fixture', env: {} });
  function open(agent: typeof a, path: string, mode = 'direct', id = durableWorkspaceId(path)!, generation = '') {
    const { instance } = agent;
    const sessionId = `sess:${instance}${generation}`;
    const evidence = { host: 'claude', cwd: path, sessionClass: 'human', origin: [], launchId: 'launch',
      attachmentId: 'attachment', attemptId: 'fixture', agentProcessIdentity: {
        machineId: 'fixture', bootId: 'boot', pidNamespace: '10', nsNet: '11', pid: process.pid, startTime: 123,
      } };
    const ready = { state: 'identity_ready', instance, sessionId, signingAvailable: true, attemptId: 'fixture' } as const;
    const invoke = (fn: () => unknown) => fn();
    const server = createMcpServer({
      root, workspaceRoot: path, sendContext: agent, sessions: { autoHeartbeat: false,
        ...(mode === 'sealed' ? { sealSigner: () => agent,
          provider: () => ({ providerTransport: 'central' as const, attachmentId: 'attached' }) } : {}),
        ...(mode === 'stdio' ? { provider: () => ({ providerTransport: 'stdio' as const, providerEvidence: evidence }) } : {}) },
      identity: { status: () => ready, retry: () => false } as never,
      participant: mode === 'direct' ? undefined : { call: invoke, ...(mode === 'read' ? { read: invoke } : {}) } as never,
    });
    servers.push(server);
    const row = server.sessions.open({
      ...(mode === 'sealed' ? { startTime: observeProcess(process.pid).startTime } : {}),
      instance, sessionId, pid: process.pid, host: 'claude', workspace: { id, path, host: 'claude', label: 'fixture' },
      launchContext: { cwd: path, command: 'fixture', tmux: { session: instance + generation, pane: '%1' } },
    });
    return {
      row, close: () => server.sessions.closeAll(),
      check: () => checkConductorClaim(root, { instance, workspaceId: id }, { identity: ready, env: {} }),
      claim: () => handleConductorClaim(root, { instance, workspaceId: id }, {
        identity: ready, env: { H2A_SESSION_CLASS: 'human' }, provider: () => evidence, transport: 'stdio',
      }),
      query: (target = id, workspacePath?: string) => server.callTool('h2a_conductor', { workspaceId: target, workspacePath }),
      delegate: (target: string, lane = target) => () => authorizeMcpVibeDelegation(root, lane, target,
        { delegatorInstance: instance, delegatorTmuxSession: instance + generation }),
    };
  }
  return { dir, root, grantor, a, b, c, main, copy, workspaceId, journal, grant, open };
}

describe.skipIf(process.platform !== 'linux')('one conductor per local clone', () => {
  for (const state of ['active', 'expired', 'missing', 'unreadable presence', 'invalid signature']) {
    function abandoned() {
      const f = fixture();
      const { root, main, copy, a, grantor, journal, open } = f;
      for (const path of [main, copy]) execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'https://example.invalid/repo']);
      const owner = open(a, main);
      const first = grantConductorSeat({ root, grantor, instance: a.instance, workspacePath: main,
        env: {}, reason: 'first', ...(state === 'expired' ? { ttlMs: 1 } : {}) });
      if (state === 'expired') expect(Date.parse(first.expiresAt)).toBeLessThanOrEqual(Date.now());
      if (state === 'missing') rmSync(main, { recursive: true });
      if (state === 'unreadable presence') writeFileSync(presenceFile(localStorePaths(root), owner.row.sessionId), '{');
      if (state === 'invalid signature') {
        owner.close();
        const lines = journal().trimEnd().split('\n');
        const row = JSON.parse(lines.pop()!);
        row.signature.value = 'broken';
        writeFileSync(join(root, 'governance', 'conductor-claims.jsonl'), [...lines, JSON.stringify(row), ''].join('\n'));
        expect(handleConductor(root, { workspacePath: main })).toMatchObject({ reason: 'operator-grant-invalid' });
      }
      return f;
    }

    it(`accepts B's verified direct claim with A ${state}`, () => {
      const { open, b, copy } = abandoned();
      expect(open(b, copy, 'stdio').claim()).toMatchObject({ claimedBy: b.instance });
    });

    it(`lists, renews and restores B with A ${state}`, async () => {
      const { open, b, copy, grant, journal } = abandoned();
      const prefix = journal();
      const holder = open(b, copy);
      const first = grant(b, copy);
      expect(await holder.query()).toMatchObject({ grantId: first.grantId, candidates: [{ instance: b.instance }] });
      const renewed = grant(b, copy);
      expect(renewed.grantId).not.toBe(first.grantId);
      expect(journal().startsWith(prefix)).toBe(true);
      holder.close();
      const bytes = journal();
      const restarted = open(b, copy);
      expect(await restarted.query()).toMatchObject({ conductor: b.instance, grantId: renewed.grantId });
      expect(restarted.delegate(copy)).not.toThrow();
      expect(journal()).toBe(bytes);
    });
  }

  it('reattaches B under a new session ID while A keeps its live grant', async () => {
    const { a, b, main, copy, open, grant, journal } = fixture();
    const left = open(a, main);
    const original = grant(a, main);
    const before = open(b, copy, 'sealed');
    const right = grant(b, copy);
    const bytes = journal();
    before.close();
    const after = open(b, copy, 'sealed', undefined, '-restart');
    expect(after.row.sessionId).not.toBe(before.row.sessionId);
    expect(after.row.attachmentSeal).toBeTruthy();
    expect(await after.query()).toMatchObject({ conductor: b.instance, grantId: right.grantId });
    expect(await left.query()).toMatchObject({ conductor: a.instance, grantId: original.grantId });
    expect(journal()).toBe(bytes);
  });

  it('drops a fresh A presence with an exited PID and accepts B’s verified claim', () => {
    const { root, a, b, main, copy, open, grant } = fixture();
    const owner = open(a, main);
    grant(a, main);
    const exited = spawnSync('true');
    expect(exited.status).toBe(0);
    writePresence(root, { ...owner.row, pid: exited.pid, heartbeatAt: new Date().toISOString() });
    expect(handleConductor(root, { workspacePath: main })).toMatchObject({ conductor: null, candidates: [] });
    expect(open(b, copy, 'stdio').claim()).toMatchObject({ claimedBy: b.instance });
  });

  it('refuses a bare claim without provider evidence', () => {
    const { open, a, main, b, copy, workspaceId } = fixture();
    const caller = open(b, copy);
    for (const id of [workspaceId, workspaceId.toUpperCase()]) {
      const peer = open(a, main, 'direct', id);
      expect(caller.claim()).toMatchObject({ error: 'claim-clone-ambiguous' });
      peer.close();
    }
  });

  it('allows attended handover with a subfolder but refuses another clone', async () => {
    const { root, open, a, main, b, copy, journal, c } = fixture(3);
    const holder = open(b, copy, 'stdio');
    const sub = join(copy, 'sub');
    mkdirSync(sub);
    open(c, sub);
    expect(holder.claim()).toMatchObject({ claimedBy: b.instance });
    const bytes = journal();
    const prepare = () => switchAgent({ agent: b.instance, cli: 'muse', model: 'muse-ember-1.1', effort: 'xhigh' },
      root, { alive: s => s.pid === process.pid, owns: s => s.sessionId === holder.row.sessionId, key: () => b.privateKeyPem }, { H2A_SESSION_CLASS: 'human' });
    expect(await prepare()).toMatchObject({ phase: 'PREPARE', next: expect.stringContaining('accept or decline') });
    const id = holder.row.workspace!.id;
    for (const spelling of [id, id.toUpperCase()]) {
      const peer = open(a, main, 'direct', spelling);
      expect(await prepare()).toMatchObject({ error: 'Ambiguous clone' });
      peer.close();
    }
    expect(journal()).toBe(bytes);
  });

  it('fails closed when a torn shared journal cannot identify the damaged seat', async () => {
    const { root, open, grant, a, main, b, copy, journal } = fixture();
    open(a, main);
    grant(a, main);
    const torn = journal().slice(0, -5);
    writeFileSync(join(root, 'governance', 'conductor-claims.jsonl'), torn);
    const caller = open(b, copy, 'stdio');
    const reason = 'claim-journal-reconciliation-required';
    expect(await caller.query()).toMatchObject({ reason, conductor: null });
    expect(caller.claim()).toMatchObject({ error: reason });
    expect(() => grant(b, copy)).toThrow(reason);
    expect(journal()).toBe(torn);
  });

  it('requires a fresh grant after a different launch and transfers only B', async () => {
    const { root, open, grant, grantor, a, b, c, main, copy } = fixture(3);
    const left = open(a, main);
    const original = grant(a, main);
    const right = open(b, copy);
    const previous = grant(b, copy);
    right.close();
    const next = open(b, copy, 'direct', undefined, '-next');
    expect(await next.query()).toMatchObject({ reason: 'operator-grant-binding-mismatch' });
    const renewed = grant(b, copy);
    const receiver = open(c, copy);
    const transfer = transferConductorSeat({ root, grantor, workspacePath: copy, instance: c.instance, env: {} });
    expect(transfer.revoked.map(row => row.grantId)).toEqual([previous.grantId, renewed.grantId]);
    expect(await receiver.query()).toMatchObject({ conductor: c.instance, grantId: transfer.grant.grantId });
    expect(await left.query()).toMatchObject({ grantId: original.grantId });
  });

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
  it('does not cross a vacant copy to reach a different repository below it', () => {
    const { main, copy, open, grant, grantor, a } = fixture();
    const middle = join(main, 'copy'), inner = join(middle, 'inner');
    renameSync(copy, middle);
    mkdirSync(inner);
    fixtureCommit(inner, 'inner');
    const holder = open(a, main), control = open(grantor, main);
    grant(a, main);
    for (const caller of [holder, control]) expect(caller.delegate(inner)).toThrow(refused);
  });

  function traceGit(dir: string, failRoot = '', after = 0) {
    const log = join(dir, 'calls');
    writeFileSync(join(dir, 'git'), `#!/bin/sh
echo "$2 $3" >> "$TRACE_CALLS"
if [ "$2" = "$FAIL_ROOT" ] && [ "$(wc -l < "$TRACE_CALLS")" -gt ${after} ]; then
  echo "fixture Git failure" >&2
  exit 1
fi
PATH="$REAL_PATH" exec git "$@"
`, { mode: 0o700 });
    vi.stubEnv('TRACE_CALLS', log);
    vi.stubEnv('FAIL_ROOT', failRoot);
    vi.stubEnv('REAL_PATH', process.env.PATH);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  }

  for (const role of ['CONTROL', 'conductor']) {
    it(`reports caller Git failure for ${role} before authorizing a vacant repository`, () => {
      const { dir, main, copy, grantor, open, grant, a } = fixture();
      const nested = join(main, 'nested');
      if (role === 'CONTROL') renameSync(copy, nested);
      else { mkdirSync(nested); fixtureCommit(nested, 'nested'); }
      const caller = open(role === 'CONTROL' ? grantor : a, main);
      if (role !== 'CONTROL') grant(a, main);
      traceGit(dir, main);
      expect(caller.delegate(nested)).toThrow(expect.objectContaining({
        message: expect.stringContaining(main + ': fixture Git failure'),
      }));
    });
  }

  it('reports a failed seat recheck after successful target binding', () => {
    const { dir, main, a, open, grant } = fixture();
    const holder = open(a, main);
    grant(a, main);
    traceGit(dir, main, 2);
    expect(holder.delegate(main)).toThrow(/claim-clone-ambiguous/);
  });

  async function routing({ dir, root, grantor }: ReturnType<typeof fixture>, cwd: string, peer: string, recipient?: string) {
    const tempRoot = join(dir, 'temps');
    mkdirSync(tempRoot);
    writeFileSync(join(tempRoot, 'worker.log'), '');
    const report = await auditTempUsage(dir, root, { proc: tempRoot, tempRoot, lanes: [{ cwd, id: 'worker' }] });
    expect.soft(report).toMatchObject({ audit: { entries: [{ notification: recipient ? 'sent' : 'no-conductor' }] } });
    if (recipient) expect(createLocalStore({ root }).readInbox(recipient)).toContainEqual(
      expect.objectContaining({ body: expect.objectContaining({ topic: 'no-tmp-audit' }) }));
    recordStop(root, { instance: peer, workStatus: 'blocked' });
    const tick = await drumbeatTick(root, { relance: () => true }, { root, selfInstance: grantor.instance });
    expect(tick.relanced).toEqual(recipient ? [] : [peer]);
  }

  for (const location of ['outside M', 'inside M', 'under CONTROL']) {
    it(`respects the seat of a foreign linked worktree with its main root ${location}`, async () => {
      const f = fixture(3, auditScratch());
      const { dir, root, main, open, grant, grantor, a, b, c } = f;
      const parent = location === 'under CONTROL' ? dir : main;
      if (parent === dir) fixtureCommit(dir, 'parent');
      const owner = join(location === 'inside M' ? main : dir, 'foreign');
      mkdirSync(owner);
      fixtureCommit(owner, 'foreign');
      const linked = join(parent, 'tmp', 'wt'), sub = join(linked, 'sub'), lane = join(parent, 'fresh');
      execFileSync('git', ['-C', owner, 'worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
      mkdirSync(sub);
      const caller = open(parent === dir ? grantor : a, parent);
      if (parent === main) grant(a, main);
      expect(caller.check()).toEqual({ ok: true });
      expect(handleConductor(root, { workspaceId: caller.row.workspace!.id })).toMatchObject({
        conductor: parent === main ? a.instance : null,
      });
      expect(caller.delegate(linked, lane)).not.toThrow();
      open(c, owner);
      grant(c, owner);
      expect(handleConductor(root, { workspacePath: owner })).toMatchObject({ conductor: c.instance });
      expect.soft(caller.delegate(linked, lane)).toThrow(refused);
      open(b, linked);
      for (const target of [linked, sub]) expect.soft(caller.delegate(target, lane)).toThrow(refused);
      await routing(f, linked, b.instance);
    });
  }

  it('refuses an unreadable main root even when Git can still read its linked worktree', () => {
    const { dir, main, grantor, open } = fixture();
    fixtureCommit(dir, 'parent');
    const linked = join(dir, 'wt');
    execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
    const caller = open(grantor, dir);
    writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/unborn\n');
    expect(durableWorkspaceId(linked)).toBeDefined();
    expect(caller.delegate(linked, join(dir, 'fresh'))).toThrow(/cannot identify the target Git clone/);
  });

  it('reports a failed Git lookup at main even when the ordinary subfolder is readable', () => {
    const { dir, main, grantor, open } = fixture();
    const sub = join(main, 'sub');
    mkdirSync(sub);
    const control = open(grantor, main);
    expect(control.delegate(sub, join(main, 'fresh'))).not.toThrow();
    writeFileSync(join(dir, 'git'), `#!/bin/sh
if [ "$1" = "-C" ] && [ "$2" = "$FAIL_ROOT" ]; then exit 1; fi
PATH="$REAL_PATH" exec git "$@"
`, { mode: 0o700 });
    vi.stubEnv('FAIL_ROOT', main);
    vi.stubEnv('REAL_PATH', process.env.PATH);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    expect(durableWorkspaceId(sub)).toBeDefined();
    expect(control.delegate(sub, join(main, 'fresh'))).toThrow(/cannot identify the target Git clone/);
  });

  it('cannot borrow the same instance’s seat in a foreign repository from another terminal', () => {
    const { root, main, open, grant, a } = fixture();
    const nested = join(main, 'nested');
    mkdirSync(nested);
    fixtureCommit(nested, 'nested');
    const outer = open(a, main);
    grant(a, main);
    const inner = open(a, nested, 'direct', undefined, '-nested');
    writePresence(root, outer.row);
    grant(a, nested);
    expect(inner.delegate(nested)).not.toThrow();
    expect(outer.delegate(nested, join(main, 'fresh'))).toThrow(refused);
  });

  it('respects an occupied intermediate repository above a vacant checkout', () => {
    const { main, open, grant, a, b } = fixture();
    const middle = join(main, 'middle'), inner = join(middle, 'inner');
    mkdirSync(inner, { recursive: true });
    fixtureCommit(middle, 'middle');
    fixtureCommit(inner, 'inner');
    const holder = open(a, main);
    grant(a, main);
    expect(holder.delegate(inner)).not.toThrow();
    const nearer = open(b, middle);
    grant(b, middle);
    expect(nearer.delegate(inner)).not.toThrow();
    expect(holder.delegate(middle)).toThrow(refused);
    expect(holder.delegate(inner)).toThrow(refused);
  });

  it('lets the main conductor and CONTROL delegate into an occupied linked worktree inside main', () => {
    const { main, a, b, c, grantor, open, grant } = fixture(3);
    const linked = join(main, 'tmp', 'wt'), sub = join(linked, 'sub'), lane = join(main, 'fresh');
    execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
    mkdirSync(sub);
    const holder = open(a, main), control = open(grantor, main);
    grant(a, main);
    open(b, linked);
    for (const caller of [holder, control]) {
      for (const target of [linked, sub]) expect.soft(caller.delegate(target, lane)).not.toThrow();
    }
    fixtureCommit(sub, 'nearer repository');
    open(c, sub);
    grant(c, sub);
    for (const caller of [holder, control]) expect(caller.delegate(sub, lane)).toThrow(refused);
  });

  it('still allows CONTROL to delegate outside any repository', () => {
    const { grantor, open } = fixture();
    const dir = mkdtempSync('/tmp/vibe-control-');
    try {
      const target = join(dir, 'child');
      mkdirSync(target);
      expect(open(grantor, dir, 'direct', 'plain').delegate(target)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const location of ['target', 'parent']) {
    it(`refuses delegation when Git cannot identify the clone at the ${location}`, () => {
      const { a, main, grant, open } = fixture();
      const outer = open(a, main);
      grant(a, main);
      const nested = join(main, 'nested');
      const target = location === 'target' ? nested : join(nested, 'child');
      mkdirSync(target, { recursive: true });
      writeFileSync(join(nested, '.git'), 'gitdir: missing\n');
      expect(outer.delegate(target)).toThrow(/cannot identify the target Git clone/);
    });
  }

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

  it('separates a subfolder terminal from the same instance at the root', () => {
    const { root, main, a, open, grant, workspaceId } = fixture();
    const sub = join(main, 'sub');
    mkdirSync(sub);
    const holder = open(a, main);
    grant(a, main);
    const other = open(a, sub, 'direct', workspaceId, '-sub');
    writePresence(root, holder.row);
    expect(holder.delegate(sub)).not.toThrow();
    expect(other.delegate(sub)).toThrow(refused);
  });

  it('refuses a missing target escaping the clone through parent segments', () => {
    const { main, copy, a, b, open, grant } = fixture();
    const holder = open(a, main);
    grant(a, main);
    open(b, copy);
    expect(holder.delegate(main + '/missing/' + '../'.repeat(main.split('/').length) + 'absent-target')).toThrow(refused);
  });

  it('rejects a single unrelated repository claiming the workspace id', () => {
    const { dir, root, open, a, workspaceId } = fixture();
    fixtureCommit(dir, 'foreign');
    open(a, dir, 'direct', workspaceId);
    expect(handleConductor(root, { workspaceId })).toMatchObject(ambiguous);
  });

  for (const location of ['subfolder', 'linked worktree']) {
    it(`refuses a caller in a ${location} targeting the main root`, async () => {
      const f = fixture(2, auditScratch());
      const { root, main, open, grant, a, b } = f;
      const path = join(main, 'worker');
      const linked = location === 'linked worktree';
      if (linked) execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '--detach', path, 'HEAD']);
      else mkdirSync(path);
      open(a, main);
      grant(a, main);
      const caller = open(b, path);
      expect(handleConductor(root, { workspaceId: caller.row.workspace!.id })).toMatchObject(linked ? ambiguous : { conductor: a.instance });
      expect(caller.check()).toEqual({ error: expect.stringContaining('trust-not-main-root') });
      expect(caller.delegate(main, join(main, 'fresh'))).toThrow(refused);
      await routing(f, main, a.instance, a.instance);
    });
  }

  it('defers to a nested repository even with an unreadable intermediate repository', async () => {
    const f = fixture(2, auditScratch());
    const { main, root, open, grant, grantor, a, b, workspaceId } = f;
    const middle = join(main, 'middle'), nested = join(middle, 'inner');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(middle, '.git'), 'gitdir: missing\n');
    fixtureCommit(nested, 'nested');
    const holder = open(a, main), control = open(grantor, main);
    grant(a, main);
    open(b, nested);
    grant(b, nested);
    expect(handleConductor(root, { workspaceId })).toMatchObject({ conductor: a.instance });
    for (const caller of [holder, control]) {
      expect(caller.check()).toEqual({ ok: true });
      expect(caller.delegate(nested, join(main, 'fresh'))).toThrow(refused);
    }
    await routing(f, nested, b.instance, b.instance);
  });

  for (const state of ['local', 'same instance', 'linked inside', 'linked outside', 'copy', 'nested copy', 'deleted', 'mirrored']) {
    it(`checks delegation, seat and routing for a ${state} peer`, async () => {
      const f = fixture(2, auditScratch());
      const { root, dir, main, copy, workspaceId, open, grant, a, b, grantor } = f;
      const local = state === 'local' || state === 'same instance';
      const cwd = local ? join(main, 'worker') : state === 'nested copy' ? join(main, 'copy') :
        state.startsWith('linked') ? join(state === 'linked inside' ? main : dir, 'wt') : copy;
      if (local) mkdirSync(cwd);
      if (state === 'nested copy') renameSync(copy, cwd);
      if (state.startsWith('linked')) execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '--detach', cwd, 'HEAD']);
      const holder = open(a, main), control = open(grantor, main);
      grant(a, main);
      const peer = state === 'same instance' ? a : b;
      const { row } = open(peer, cwd, 'direct', undefined, '-peer');
      if (peer === a) writePresence(root, holder.row);
      if (state === 'mirrored') writePresence(root, { ...row, mirroredAt: new Date().toISOString() });
      if (state === 'deleted') renameSync(copy, copy + '-moved');
      const ambiguousId = ['copy', 'nested copy', 'deleted'].includes(state);
      expect(handleConductor(root, { workspaceId })).toMatchObject(ambiguousId ? ambiguous : { conductor: a.instance });
      for (const caller of [holder, control]) {
        expect(caller.check()).toEqual({ ok: true });
        const delegate = caller.delegate(cwd, join(main, 'fresh'));
        if (local || state === 'linked inside') expect.soft(delegate).not.toThrow();
        else expect(delegate).toThrow(state === 'deleted' ? /cannot identify the target Git clone|requires a live conductor/ : refused);
      }
      await routing(f, cwd, peer.instance, local ? a.instance : undefined);
    });
  }

  for (const state of ['non-Git', 'new Git', 'legacy', 'second clone with a legacy ID',
    'non-Git subfolder', 'legacy subfolder', 'durable subfolder']) {
    it(`checks delegation, seat and routing for a legacy holder with a ${state} lane`, async () => {
      const f = fixture(2, auditScratch());
      const { root, dir, main, copy, open, a, b } = f;
      const plain = state.startsWith('non-Git') || state === 'new Git';
      const owner = plain ? mkdtempSync('/tmp/vibe-legacy-') : main;
      if (plain) onTestFinished(() => rmSync(owner, { recursive: true, force: true }));
      if (state === 'new Git') execFileSync('git', ['-C', owner, 'init', '-q']);
      if (plain) expect(durableWorkspaceId(owner)).toBeUndefined();
      const id = legacyPathWorkspaceId(owner);
      const other = state === 'second clone with a legacy ID';
      const cwd = other ? copy : state.endsWith('subfolder') ? join(owner, 'sub') : owner;
      if (state.endsWith('subfolder')) mkdirSync(cwd);
      const holder = open(a, owner, 'direct', id);
      if (other) {
        // A dead presence of the same instance in the copy cannot make its live seat local.
        writePresence(root, { ...holder.row, sessionId: 'sess:stale', pid: spawnSync('true').pid,
          workspace: { ...holder.row.workspace!, path: cwd } });
      }
      const claim = { type: 'claim', workspaceId: id, instance: a.instance, at: new Date().toISOString() };
      mkdirSync(join(root, 'governance'), { recursive: true });
      writeFileSync(join(root, 'governance', 'conductor-claims.jsonl'), JSON.stringify(claim) + '\n');
      captureLegacyClaimCutoff(root);
      open(b, cwd, 'direct', state === 'durable subfolder' ? undefined : id);
      expect(handleConductor(root, { workspaceId: id })).toMatchObject({ conductor: a.instance });
      expect(holder.check()).toEqual(plain ? { ok: true } : { error: expect.stringContaining('trust-presence-not-live') });
      if (plain) expect(holder.claim()).toEqual({ error: 'trust-caller-unverified' });
      const delegate = holder.delegate(cwd, join(dir, 'fresh'));
      if (state === 'new Git') expect(delegate).toThrow(/cannot identify the target Git clone/);
      else if (other) expect(delegate).toThrow(refused);
      else expect.soft(delegate).not.toThrow();
      await routing(f, cwd, b.instance, cwd === owner ? a.instance : undefined);
    });
  }

  it('allows delegation after a second caller opens an ordinary subfolder', async () => {
    const { main, a, b, open, grant } = fixture();
    const sub = join(main, 'tmp', 'lane');
    mkdirSync(sub, { recursive: true });
    const holder = open(a, main);
    grant(a, main);
    const reader = open(b, sub);
    expect(holder.delegate(main)).not.toThrow();
    expect(holder.delegate(sub, main)).not.toThrow();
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
        const expected = { workspaceId: moved.row.workspace!.id, ...ambiguous, claimedBy: null, candidates: [], live: false };
        expect(handleConductor(root, { workspaceId: expected.workspaceId })).toStrictEqual(expected);
        expect(await moved.query()).toStrictEqual(expected);
        expect(handleConductor(root, { workspacePath: lane })).toMatchObject(ambiguous);
      }
    });
  }
});

describe.skipIf(process.platform !== 'linux')('conductor queries and writes', () => {
  for (const linked of [false, true]) {
    it(`explains bare ${linked ? 'linked' : 'legacy Git'} claims equally with and without writing`, () => {
      const { root, dir, main, a, open } = fixture();
      const path = linked ? join(dir, 'linked') : main;
      if (linked) execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '--detach', path, 'HEAD']);
      const workspaceId = linked ? durableWorkspaceId(path)! : legacyPathWorkspaceId(path);
      open(a, path, 'stdio', workspaceId);
      const args = { instance: a.instance, workspaceId };
      const result = checkConductorClaim(root, args, { env: {} });
      expect.soft(result).toEqual({ error: expect.stringContaining(linked ? 'trust-not-main-root' : 'trust-presence-not-live') });
      if (linked) expect.soft(result).toEqual({ error: expect.stringContaining(`repoMainRoot=${main}`) });
      expect.soft(handleConductorClaim(root, args, { env: {} })).toEqual(result);
    });
  }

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
      expect(bare).toMatchObject(ambiguous);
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

  it('resolves the id alone with a session in an ordinary subfolder', () => {
    const { root, main, workspaceId, a, b, open, grant, grantor } = fixture();
    const sub = join(main, 'tmp', 'lane');
    mkdirSync(sub, { recursive: true });
    open(b, sub);
    open(a, main);
    const first = grant(a, main);
    expect(handleConductor(root, { workspaceId })).toMatchObject({
      conductor: a.instance, candidates: [{ instance: a.instance }],
    });
    expect(handleConductorLaunch(root, { workspaceId }, { runTrackActivity })).toMatchObject({ conductorLive: true });
    const args = { root, workspaceId, grantor, reason: 'fixture', env: {} };
    expect(() => grantConductorSeat({ ...args, instance: b.instance })).toThrow('trust-not-main-root');
    const renewed = grantConductorSeat({ ...args, instance: a.instance });
    expect(renewed.grantId).not.toBe(first.grantId);
    for (const { grantId } of [first, renewed]) revokeConductorSeat({ ...args, grantId });
    expect(handleConductor(root, { workspaceId })).toMatchObject({ conductor: null });
    expect(reconcileDeadConductorClaim({ root, workspaceId, instance: a.instance, actor: 'operator' }))
      .toMatchObject({ error: 'no-standing-claim' });
  });

  it('only allows the root session of the same instance to claim by id', () => {
    const { root, main, a, open } = fixture();
    const sub = join(main, 'sub');
    mkdirSync(sub);
    const holder = open(a, main, 'stdio');
    const other = open(a, sub, 'stdio', holder.row.workspace!.id, '-sub');
    writePresence(root, holder.row);
    expect(other.claim()).toHaveProperty('error');
    expect(holder.claim()).toMatchObject({ claimedBy: a.instance });
  });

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
