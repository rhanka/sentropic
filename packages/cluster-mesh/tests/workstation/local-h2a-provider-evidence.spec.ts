/**
 * D5 (P13): upstream loaded provider evidence synchronously inside
 * `createMcpServer`, so a session opened in the same tick already
 * carries provider proof and its conductor claim verifies against it.
 * The port must keep that synchronicity via `registerProviderEvidence`
 * (the already-loaded module). The loader-only registration is the D5
 * failure mode: the opening tick has no proof.
 *
 * Scope note: the full open -> claim journey (identity signer,
 * generation binding) is covered by h2a's `conductor-provider` and
 * `conductor-muse-parity` suites run through the thin host (F5). This
 * spec pins the ported mechanism at its exact defect site: `observe()`
 * consulted by the synchronous `h2a_session_open` handler.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  registerProviderEvidence,
  registerProviderEvidenceLoader,
  resetInjectionsForTesting,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { createMcpServer } from '../../src/workstation/local/h2a/runtime/mcp/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'provider-evidence-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => resetInjectionsForTesting());

function fixture() {
  const root = mkdtempSync(join(scratch, 'root-'));
  const workspaceRoot = realpathSync(mkdtempSync(join(scratch, 'ws-')));
  // A well-formed direct-provider observation for this process/workspace.
  const evidence = {
    cwd: workspaceRoot,
    host: 'muse',
    sessionClass: 'human',
    run: 'fixture-run',
    launchId: 'fixture-launch',
  };
  const directProvider = (_root: string, attachmentId: string) => ({ ...evidence, attachmentId });
  return { root, workspaceRoot, evidence, directProvider };
}

describe('provider evidence in the opening tick (D5)', () => {
  it('a session opened in the same tick carries provider proof (sync registration)', () => {
    const { root, workspaceRoot, evidence, directProvider } = fixture();
    registerProviderEvidence({ directProvider });
    const server = createMcpServer({ root, workspaceRoot, transport: 'stdio' });
    // No await between server creation and the open: the same tick.
    const opened = server.callTool('h2a_session_open', {
      instance: 'muse:fixture-1',
      host: 'muse',
      pid: process.pid,
    }) as { session?: { providerEvidence?: unknown }; error?: string };
    expect(opened.error, JSON.stringify(opened)).toBeUndefined();
    expect(opened.session?.providerEvidence).toMatchObject(evidence);
  });

  it('the loader-only registration cannot prove the opening tick (D5 control)', () => {
    const { root, workspaceRoot, directProvider } = fixture();
    registerProviderEvidenceLoader(
      () => new Promise((resolve) => setTimeout(() => resolve({ directProvider }), 50)),
    );
    const server = createMcpServer({ root, workspaceRoot, transport: 'stdio' });
    const opened = server.callTool('h2a_session_open', {
      instance: 'muse:fixture-1',
      host: 'muse',
      pid: process.pid,
    }) as { session?: { providerEvidence?: unknown }; error?: string };
    expect(opened.error, JSON.stringify(opened)).toBeUndefined();
    expect(opened.session?.providerEvidence).toBeUndefined();
  });
});
