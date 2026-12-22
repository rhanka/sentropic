/**
 * D5 (P13): upstream loaded provider evidence synchronously inside
 * `createMcpServer`, so a session opened in the same tick already
 * carries provider proof and its conductor claim verifies against it.
 * The port must keep that synchronicity via `registerProviderEvidence`
 * (the already-loaded module). The loader-only registration is the D5
 * failure mode: the opening tick has no proof and the claim is refused
 * `attachment-provider-unverified`.
 *
 * Both cases below run the real journey in ONE tick — create the
 * server, `h2a_session_open`, `h2a_conductor_claim`, no await in
 * between (the no-participant dispatch is synchronous) — against a
 * real git workspace, live presence and claim journal. The fake
 * identity/signer mirror h2a's own provider harness shapes; only the
 * provider-evidence peer itself is faked (it is the seam under test).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// The test-lane containers have no /etc/machine-id, without which the
// claim's git binding cannot form (upstream harnesses run on hosts that
// have one). Same fixture pattern as local-control.spec.ts: only the
// machine-id read is substituted, everything else stays real.
const machine = vi.hoisted(() => ({ id: 'b2'.repeat(16) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    default: fs,
    readFileSync: (path: string, ...rest: []) =>
      path === '/etc/machine-id' || path === '/var/lib/dbus/machine-id'
        ? machine.id
        : fs.readFileSync(path, ...rest),
  };
});
import {
  registerProviderEvidence,
  registerProviderEvidenceLoader,
  resetInjectionsForTesting,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { createMcpServer, type McpServer } from '../../src/workstation/local/h2a/runtime/mcp/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'provider-evidence-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => resetInjectionsForTesting());

const INSTANCE = 'muse:fixture:aaaaaaaaaaaa';
const SESSION_ID = 'sess:fixture';
const ATTEMPT_ID = 'generation-1';

// A root commit without depending on any configured git identity: the
// author/committer lines are embedded in the commit object itself.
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

function fixture() {
  const root = mkdtempSync(join(scratch, 'root-'));
  const workspaceRoot = realpathSync(mkdtempSync(join(scratch, 'ws-')));
  fixtureCommit(workspaceRoot);
  // A well-formed direct-provider observation for this process/workspace
  // (journal validation requires the full identity frame). No attemptId:
  // session open stamps the identity generation onto it, exactly as the
  // real peer's `{ ...launch, attachmentId }` flows.
  const directProvider = (_root: string, attachmentId: string) => ({
    host: 'muse',
    cwd: workspaceRoot,
    sessionClass: 'human',
    origin: [] as string[],
    run: 'fixture-run',
    launchId: 'fixture-launch',
    agentProcessIdentity: {
      machineId: 'fixture-machine',
      bootId: 'fixture-boot',
      pidNamespace: '10',
      nsNet: '11',
      pid: process.pid,
      startTime: 123,
    },
    attachmentId,
  });
  const identity = {
    status: () => ({
      state: 'identity_ready' as const,
      signingAvailable: true,
      instance: INSTANCE,
      sessionId: SESSION_ID,
      attemptId: ATTEMPT_ID,
    }),
  };
  return { root, workspaceRoot, directProvider, identity };
}

function openAndClaimSameTick(server: McpServer, workspaceRoot: string) {
  // No await between creation, open and claim: one synchronous burst.
  const opened = server.callTool('h2a_session_open', {
    instance: INSTANCE,
    sessionId: SESSION_ID,
    host: 'muse',
    pid: process.pid,
  }) as { session?: { providerEvidence?: unknown }; error?: string };
  const claim = server.callTool('h2a_conductor_claim', {
    instance: INSTANCE,
    workspacePath: workspaceRoot,
  }) as { claimedBy?: string | null; error?: string };
  return { opened, claim };
}

describe('provider evidence in the opening tick (D5)', () => {
  it('open + claim in the same tick succeeds with synchronous registration', () => {
    const { root, workspaceRoot, directProvider, identity } = fixture();
    registerProviderEvidence({ directProvider });
    const server = createMcpServer({
      root,
      workspaceRoot,
      transport: 'stdio',
      focusEnv: { H2A_SESSION_CLASS: 'human' },
      identity: identity as never,
      sendContext: { instance: INSTANCE, privateKeyPem: 'fixture' },
    });
    try {
      const { opened, claim } = openAndClaimSameTick(server, workspaceRoot);
      expect(opened.error, JSON.stringify(opened)).toBeUndefined();
      expect(opened.session?.providerEvidence).toMatchObject({
        cwd: workspaceRoot,
        host: 'muse',
        sessionClass: 'human',
        attemptId: ATTEMPT_ID,
      });
      expect(claim.error, JSON.stringify(claim)).not.toBe('attachment-provider-unverified');
      expect(claim.error, JSON.stringify(claim)).toBeUndefined();
      expect(claim.claimedBy).toBe(INSTANCE);
    } finally {
      server.sessions.closeAll();
    }
  }, 30_000);

  it('open + claim in the same tick is refused unverified with loader-only registration (D5 control)', () => {
    const { root, workspaceRoot, directProvider, identity } = fixture();
    registerProviderEvidenceLoader(
      () => new Promise((resolve) => setTimeout(() => resolve({ directProvider }), 50)),
    );
    const server = createMcpServer({
      root,
      workspaceRoot,
      transport: 'stdio',
      focusEnv: { H2A_SESSION_CLASS: 'human' },
      identity: identity as never,
      sendContext: { instance: INSTANCE, privateKeyPem: 'fixture' },
    });
    try {
      const { opened, claim } = openAndClaimSameTick(server, workspaceRoot);
      expect(opened.error, JSON.stringify(opened)).toBeUndefined();
      // The opening tick had no proof to store...
      expect(opened.session?.providerEvidence).toBeUndefined();
      // ...so the claim against that open is refused as unverified,
      // however the late loader fill-in lands afterwards.
      expect(claim.error, JSON.stringify(claim)).toBe('attachment-provider-unverified');
    } finally {
      server.sessions.closeAll();
    }
  }, 30_000);
});
