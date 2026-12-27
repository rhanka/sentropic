/**
 * rc.18 grant re-attach (port of rhanka/h2a `origin/main`
 * `packages/h2a/test/conductor-grant-reattach.test.js`): an operator
 * grant survives a reconnect of the SAME instance — new sessionId,
 * same central attachment, same live process launch, seal by the
 * granted key. Everything else keeps
 * `operator-grant-binding-mismatch`.
 *
 * Adaptations for this tree: vitest instead of node:test, deep source
 * imports instead of `../dist`, the house package-tmp scratch and
 * plumbing-commit fixture instead of the h2a qualification helpers,
 * the house machine-id substitution (test lanes have no
 * /etc/machine-id), and the two-argument `revokeInstanceKey`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// Same fixture pattern as local-h2a-provider-evidence.spec.ts: only
// the machine-id read is substituted, everything else stays real.
const machine = vi.hoisted(() => ({ id: 'c3'.repeat(16), hideBirth: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    default: {
      ...fs,
      readFileSync: (path: string, ...rest: []) => {
        if (machine.hideBirth && path === `/proc/${process.pid}/stat`)
          throw Object.assign(new Error('fixture proc entry is unreadable'), { code: 'EACCES' });
        return fs.readFileSync(path, ...rest);
      },
    },
    readFileSync: (path: string, ...rest: []) =>
      path === '/etc/machine-id' || path === '/var/lib/dbus/machine-id'
        ? machine.id
        : fs.readFileSync(path, ...rest),
  };
});
import { resetInjectionsForTesting } from '../../src/workstation/local/h2a/inject-ports.js';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import { conductorFor } from '../../src/workstation/local/h2a/runtime/governance/conductor.js';
import { grantConductorSeat, revokeConductorSeat } from '../../src/workstation/local/h2a/runtime/governance/operator-seat-grant.js';
import { currentIdentity, observeProcess } from '../../src/workstation/local/h2a/runtime/handover/admission.js';
import { OwnershipRegistry } from '../../src/workstation/local/h2a/runtime/handover/ownership.js';
import { publishState } from '../../src/workstation/local/h2a/runtime/handover/state.js';
import { sealSession } from '../../src/workstation/local/h2a/runtime/identity/session-seal.js';
import { durableWorkspaceId } from '../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import { listPresence, readPresence, writePresence } from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { localStorePaths, presenceFile } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { handleSessionOpenAsync } from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { SessionRegistry } from '../../src/workstation/local/h2a/runtime/mcp/sessions.js';
import { runMcpStdio, type RunMcpStdioOptions } from '../../src/workstation/local/h2a/runtime/mcp/stdio.js';

const MISMATCH = 'operator-grant-binding-mismatch';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'grant-reattach-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => resetInjectionsForTesting());

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

// A root commit without depending on any configured git identity
// (house plumbing fixture, cf. local-h2a-provider-evidence.spec.ts).
function fixtureCommit(cwd: string): void {
  const git = (args: string[], input?: string): string =>
    execFileSync('git', args, {
      cwd,
      input,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: cwd },
    }).trim();
  git(['init', '-q']);
  const tree = git(['write-tree']);
  const person = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  const commit = git(
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    `tree ${tree}\nauthor ${person}\ncommitter ${person}\n\nfixture\n`,
  );
  git(['update-ref', 'HEAD', commit]);
}

type Agent = { instance: string; publicKeyPem: string; privateKeyPem: string };

function fixture() {
  const dir = mkdtempSync(join(scratch, 'case-'));
  const root = join(dir, 'store');
  const repo = join(dir, 'main');
  mkdirSync(repo, { recursive: true });
  fixtureCommit(repo);
  const workspaceId = durableWorkspaceId(repo);
  if (!workspaceId) throw new Error('fixture workspace id');
  const store = createLocalStore({ root });
  const who = (instance: string, digit: string, roles: string[]): Agent => {
    const agent = { instance, ...keypair() };
    store.registerInstance({
      id: instance,
      instance,
      agentUuid: `${digit.repeat(8)}-1111-4111-8111-111111111111`,
      roles,
      scopes: [workspaceId],
      capabilities: [],
      endpoints: [],
      publicKeys: [agent.publicKeyPem],
      acceptedPolicies: [],
      createdAt: new Date().toISOString(),
    } as never);
    return agent;
  };
  const grantor = who('claude:swarm:111111111111', '1', ['CONTROL']);
  const grantee = who('claude:pine:222222222222', '2', ['AGENTS']);
  const other = who('claude:oak:333333333333', '3', ['AGENTS']);
  const row = (agent: Agent, sessionId: string, overrides: Record<string, unknown> = {}): H2ASession => {
    const now = new Date().toISOString();
    const pid = (overrides.pid as number | undefined) ?? process.pid;
    return {
      instance: agent.instance,
      sessionId,
      attachmentId: 'att-1',
      state: 'live',
      startedAt: now,
      heartbeatAt: now,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      providerTransport: 'central',
      pid,
      startTime: observeProcess(pid).startTime,
      workspace: { id: workspaceId, path: repo, host: 'claude', label: 'fixture' },
      ...overrides,
    } as H2ASession;
  };
  /** Replace every presence with one row, as a central restart does. */
  const only = (session: H2ASession) => {
    rmSync(join(root, 'presence'), { recursive: true, force: true });
    writePresence(root, session);
  };
  const grant = (now: () => number = Date.now) =>
    grantConductorSeat({ root, grantor, instance: grantee.instance, workspacePath: repo, reason: 'test', env: {}, now });
  const elect = (opts: Record<string, unknown> = {}) =>
    conductorFor({ root, workspaceId, workspacePath: repo, ...opts } as never);
  return {
    root, repo, store, grantor, grantee, other, row, only, grant, elect,
    journal: join(root, 'governance', 'conductor-claims.jsonl'),
    audit: join(root, 'governance', 'operator-seat-grant-audit.jsonl'),
  };
}

type Fixture = ReturnType<typeof fixture>;

function seated() {
  const f = fixture();
  f.only(sealSession(f.row(f.grantee, 'sess:before'), f.grantee));
  const grant = f.grant() as unknown as { grantId: string; expiresAt: string };
  expect(f.elect().conductor).toBe(f.grantee.instance);
  return { ...f, grant };
}

const back = (f: Fixture, overrides: Record<string, unknown> = {}) =>
  sealSession(f.row(f.grantee, 'sess:after', overrides), f.grantee);

describe('operator grant re-attach (rc.18)', () => {
  it('the same instance returning under a new sessionId keeps its seat without a journal write', () => {
    const f = seated();
    const bytes = readFileSync(f.journal, 'utf8');
    f.only(back(f));
    const seat = f.elect();
    expect(seat.conductor, seat.reason).toBe(f.grantee.instance);
    expect(seat.grantId).toBe(f.grant.grantId);
    expect(seat.providerVerified).toBe(false);
    expect(readFileSync(f.journal, 'utf8')).toBe(bytes);
  }, 30_000);

  it('another instance never takes the seat, even with the same attachmentId and process', () => {
    const f = seated();
    f.only(sealSession(f.row(f.other, 'sess:after'), f.other));
    expect(f.elect().conductor).toBeNull();
    expect(f.elect().reason).toBe(MISMATCH);
    // The other instance's key cannot seal a row that names the grantee.
    expect(sealSession(f.row(f.grantee, 'sess:after'), f.other).attachmentSeal).toBeUndefined();
    expect(
      sealSession(f.row(f.grantee, 'sess:after'), { instance: f.grantee.instance, privateKeyPem: 'not a key' })
        .attachmentSeal,
    ).toBeUndefined();
    const forged = sealSession(f.row(f.grantee, 'sess:after'), {
      instance: f.grantee.instance,
      privateKeyPem: f.other.privateKeyPem,
    });
    expect(forged.attachmentSeal).toBeTruthy();
    f.only(forged);
    expect(f.elect().reason).toBe(MISMATCH);
  }, 30_000);

  it('an unsealed, replayed or differently attached caller is refused', () => {
    const f = seated();
    const sealed = back(f);
    const { attachmentSeal: _seal, ...unsealed } = sealed as H2ASession & { attachmentSeal?: unknown };
    for (const [label, session] of [
      ['unsealed', unsealed],
      ['seal replayed on another sessionId', { ...sealed, sessionId: 'sess:replay' }],
      ['malformed seal', { ...unsealed, attachmentSeal: 'x' }],
      ['other attachment', back(f, { attachmentId: 'att-2' })],
      ['no attachment', (({ attachmentId: _att, ...rest }: H2ASession) => rest)(sealed)],
    ] as [string, H2ASession][]) {
      f.only(session);
      expect(f.elect().conductor, label).toBeNull();
      expect(f.elect().reason, label).toBe(MISMATCH);
    }
  }, 30_000);

  it('the granted key in another live process is refused', () => {
    const f = seated();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const session = back(f, { pid: child.pid });
      expect(session.attachmentSeal, 'the other process is alive and correctly sealed').toBeTruthy();
      f.only(session);
      expect(f.elect().conductor).toBeNull();
      expect(f.elect().reason).toBe(MISMATCH);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  it('missing or tampered grant evidence is refused; a torn audit line is harmless', () => {
    const f = seated();
    const audit = readFileSync(f.audit, 'utf8');
    f.only(back(f));
    appendFileSync(f.audit, `{"type":"grant","grantId":"${f.grant.grantId}"`);
    expect(f.elect().conductor).toBe(f.grantee.instance);
    const tampered = JSON.parse(audit) as { launchSignature: { value: string } };
    tampered.launchSignature.value = Buffer.alloc(64).toString('base64');
    const { launch: _launch, launchSignature: _sig, ...legacy } = JSON.parse(audit) as Record<string, unknown>;
    for (const content of ['', JSON.stringify(tampered) + '\n', JSON.stringify(legacy) + '\n']) {
      writeFileSync(f.audit, content);
      expect(f.elect().reason).toBe(MISMATCH);
    }
    rmSync(f.audit);
    expect(f.elect().reason).toBe(MISMATCH);
  }, 30_000);

  it('re-attachment never outlives revocation, expiry or the granted key', async () => {
    const f = seated();
    f.only(back(f));
    expect(f.elect({ now: Date.parse(f.grant.expiresAt), expiryMs: 2 ** 40 }).conductor).toBeNull();
    revokeConductorSeat({
      root: f.root, grantor: f.grantor, grantId: f.grant.grantId, reason: 'test', env: {},
      now: () => Date.now() + 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.elect().conductor).toBeNull();
    const g = seated();
    g.only(back(g));
    g.store.revokeInstanceKey(g.grantee.instance, g.grantee.publicKeyPem);
    expect(g.elect().reason).toBe(MISMATCH);
  }, 30_000);

  it('the session registry seals only the rows of the instance it signs for', () => {
    const f = fixture();
    const observeStartTime = vi.fn(() => undefined);
    const sessions = new SessionRegistry(f.root, {
      autoHeartbeat: false,
      defaultPid: process.pid,
      observeStartTime,
      provider: () => ({ providerTransport: 'central', attachmentId: 'att-1' }),
      sealSigner: () => f.grantee,
    });
    const own = sessions.open({ instance: f.grantee.instance, sessionId: 'sess:own' });
    expect(own.attachmentSeal?.by).toBe(f.grantee.instance);
    const renamed = sessions.open({ instance: f.grantee.instance, sessionId: 'sess:own', name: 'renamed' });
    expect(renamed.attachmentSeal).toEqual(own.attachmentSeal);
    expect(sessions.open({ instance: f.other.instance, sessionId: 'sess:other' }).attachmentSeal).toBeUndefined();
    rmSync(presenceFile(localStorePaths(f.root), own.sessionId));
    observeStartTime.mockClear();
    const replacement = sessions.open({ instance: f.grantee.instance, sessionId: 'sess:replacement' });
    expect(replacement.attachmentSeal?.by).toBe(f.grantee.instance);
    // A central open must not refresh the swept predecessor before publishing.
    expect(observeStartTime).toHaveBeenCalledExactlyOnceWith(process.pid);
  }, 30_000);

  it('repairs a swept sealed row before its first heartbeat while preserving the central grant', async () => {
    const f = seated();
    // This single-writer fixture issues a real token without a platform flock.
    const directory = join(f.root, 'participant-test');
    mkdirSync(directory, { mode: 0o700 });
    const registry = new OwnershipRegistry({
      directory, generation: randomUUID(),
      processIdentity: currentIdentity(), skipSyncInit: true,
    });
    publishState(registry.revisionPath, { schemaVersion: 1, revision: 1 }, 'participantRevision');
    const token = await registry.publishAttachmentLocked({
      attachmentId: 'att-1', presenceSessionId: 'pending:att-1', expectedInstance: f.grantee.instance,
    }, undefined, undefined);
    const participant = { token, transferred: () => false } as RunMcpStdioOptions['participant'];
    const stdin = new PassThrough();
    const sink = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
    const request = f.row(f.grantee, 'sess:before');
    let server: Parameters<NonNullable<RunMcpStdioOptions['onServer']>>[0] | undefined;
    const serving = runMcpStdio({
      root: f.root, workspaceRoot: f.repo, stdin, stdout: sink(), stderr: sink(), sessionEnv: {},
      centralAttachment: true, participant, agentPid: request.pid, agentStartTime: request.startTime,
      store: f.store, sendContext: f.grantee, autoOpen: { instance: request.instance, workspace: request.workspace },
      onServer: value => { server = value; },
    });
    try {
      await vi.waitFor(() => {
        expect(listPresence(f.root, { sweep: false })).toEqual([
          expect.objectContaining({ sessionId: expect.not.stringMatching(/^sess:before$/), attachmentSeal: expect.any(Object) }),
        ]);
      });
      const [row] = listPresence(f.root, { sweep: false });
      expect(f.elect()).toMatchObject({ conductor: f.grantee.instance, grantId: f.grant.grantId });
      machine.hideBirth = true;
      rmSync(presenceFile(localStorePaths(f.root), row.sessionId));
      expect(readPresence(f.root, row.sessionId)).toBeUndefined();
      expect(await handleSessionOpenAsync(server!.sessions, {
        instance: row.instance, sessionId: row.sessionId, name: 'reopened',
      })).toMatchObject({ session: { name: 'reopened', startTime: request.startTime, attachmentSeal: row.attachmentSeal } });
      const reopened = readPresence(f.root, row.sessionId)!;
      machine.hideBirth = false;
      const beat = await server!.sessions.touchAsync(row.sessionId);
      expect(beat).toMatchObject({ name: 'reopened', attachmentSeal: row.attachmentSeal });
      expect(Date.parse(beat!.heartbeatAt)).toBeGreaterThan(Date.parse(reopened.heartbeatAt));
      expect(f.elect()).toMatchObject({ conductor: f.grantee.instance, grantId: f.grant.grantId });
    } finally {
      machine.hideBirth = false;
      stdin.end();
      await serving;
    }
  });

  it('keeps the previous row when changed signed fields cannot be sealed', async () => {
    const f = fixture();
    let attachmentId = 'att-1';
    let signer: Agent | undefined = f.grantee;
    const sessions = new SessionRegistry(f.root, {
      autoHeartbeat: false,
      provider: () => ({ providerTransport: 'central', attachmentId }),
      sealSigner: () => signer,
    });
    const request = { instance: f.grantee.instance, sessionId: 'sess:own' };
    const opened = await sessions.openAsync(request);
    expect(opened.attachmentSeal).toBeDefined();
    const before = readPresence(f.root, request.sessionId);
    signer = undefined;
    attachmentId = 'att-2';
    expect(await handleSessionOpenAsync(sessions, request)).toMatchObject({ code: 'session_seal_unavailable', retryable: true });
    expect(readPresence(f.root, request.sessionId)).toEqual(before);
  });
});
