/**
 * Timing-hunt regressions (P13): T4 — a server must refuse a Track
 * surface that froze empty at import; T7 — the served h2a version is
 * read at first use (not frozen at import) and an unregistered focus
 * kit refuses by name instead of reading as unknown.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'timing-hunt-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PORTS = '../../src/workstation/local/h2a/inject-ports.js';
const SERVER = '../../src/workstation/local/h2a/runtime/mcp/server.js';
const IDENTITY = '../../src/workstation/local/h2a/runtime/mcp/focus-renderer-identity.js';
const MCP_NAMES = '../../src/workstation/local/h2a/mcp.js';
type PortsModule = typeof import('../../src/workstation/local/h2a/inject-ports.js');
type ServerModule = typeof import('../../src/workstation/local/h2a/runtime/mcp/server.js');
type IdentityModule = typeof import('../../src/workstation/local/h2a/runtime/mcp/focus-renderer-identity.js');

async function fakeTrack(ports: PortsModule): Promise<void> {
  const names = (await import(MCP_NAMES)) as { H2A_CLI_MCP_TOOL_NAMES: readonly string[] };
  const descriptors = names.H2A_CLI_MCP_TOOL_NAMES.filter((name) => name.startsWith('track_')).map(
    (name) => ({ name, description: `${name} fixture`, inputSchema: { type: 'object' } }),
  );
  ports.registerTrackMcp({ descriptors, callTool: () => ({ text: 'fixture' }) });
}

describe('Track surface coherence at serve time (T4)', () => {
  it('refuses to serve when Track registered after the tools snapshot froze', async () => {
    vi.resetModules();
    // Server (and its tools snapshot) evaluate BEFORE any registration.
    const serverMod = (await import(SERVER)) as ServerModule;
    const ports = (await import(PORTS)) as PortsModule;
    await fakeTrack(ports);
    const root = mkdtempSync(join(scratch, 't4-late-'));
    expect(() => serverMod.createMcpServer({ root, transport: 'stdio' })).toThrow(
      /h2a MCP tool descriptor missing for/,
    );
  });

  it('serves the Track tools when Track registered before the snapshot', async () => {
    vi.resetModules();
    const ports = (await import(PORTS)) as PortsModule;
    await fakeTrack(ports);
    const serverMod = (await import(SERVER)) as ServerModule;
    const root = mkdtempSync(join(scratch, 't4-early-'));
    const server = serverMod.createMcpServer({ root, transport: 'stdio' });
    const names = server.listTools().map((tool) => tool.name);
    expect(names).toContain('track_report');
    expect(names).toContain('track_query');
  });
});

describe('served version and focus kit at first use (T7)', () => {
  it('an unregistered kit refuses by name; after registration the version heals', async () => {
    vi.resetModules();
    const identity = (await import(IDENTITY)) as IdentityModule;
    const ports = (await import(PORTS)) as PortsModule;
    expect(() => identity.readFocusRendererIdentity()).toThrow(ports.InjectionNotRegisteredError);

    const hostRoot = mkdtempSync(join(scratch, 't7-host-'));
    writeFileSync(
      join(hostRoot, 'package.json'),
      JSON.stringify({ name: '@sentropic/h2a', version: '9.9.9-fixture' }),
    );
    ports.registerHostPaths(ports.hostPathsFromPackageRoot(hostRoot));
    const read = identity.readFocusRendererIdentity();
    // Version read at first use (after registration), not frozen wrong.
    expect(read.h2aVersion).toBe('9.9.9-fixture');
    // Kit files genuinely absent under the registered root still degrade.
    expect(read.rendererVersion).toBe('unknown');
    expect(read.rendererDigest).toBe('sha256:unknown');
  });
});

describe('webjobs verb flags read the live V2 table (P13-4)', () => {
  it('refuses a v2 flag on the wrong verb even when verbs evaluated first', async () => {
    vi.resetModules();
    // Verbs evaluate BEFORE any webjobs registration: the old
    // import-time snapshot froze empty here and accepted every flag.
    const verbs = (await import(
      '../../src/workstation/local/h2a/runtime/subcontractors/webjobs-cli-verbs.js'
    )) as typeof import('../../src/workstation/local/h2a/runtime/subcontractors/webjobs-cli-verbs.js');
    const ports = (await import(PORTS)) as PortsModule;
    ports.registerWebjobs({
      V2_KEYS: { end: ['holdReason'] },
      foldWebjobs: () => undefined,
      projectWebLanes: () => undefined,
      commitWebjob: () => ({ code: 0 }),
      jobIdFor: () => 'fixture',
      scopedKeyFor: () => 'fixture',
    });
    expect(() => verbs.parseVerb(['enqueue', '--hold-reason', 'x'])).toThrow(
      /a flag is not accepted on this verb/,
    );
    expect(verbs.parseVerb(['end', '--hold-reason', 'x']).verb).toBe('end');
  });
});
