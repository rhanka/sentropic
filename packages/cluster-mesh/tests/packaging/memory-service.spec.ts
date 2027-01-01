import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enabled, fixtureDir, runNode } from './helpers.js';

// MEM-C1: the memory service from the packed bytes, with the cold-installed
// Engram peer and the durable SQLite kernel of the package. The governed half
// needs PostgreSQL and is proven by tests/engram-memory/closing.spec.ts.
const SERVICE_PROBE = `
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClusterMeshModules } from '@sentropic/cluster-mesh';
import { createMemoryService, openSqliteSessionDb } from '@sentropic/cluster-mesh/compose/memory';
import { deriveSessionFrontIdempotencyKey } from '@sentropic/engram/session-front-contracts';

const NOW = '2026-11-14T20:00:00.000Z';
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const seed = createHash('sha256').update('sentropic pkg mandate seed', 'utf8').digest();
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
const publicKeyPem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
const trustRoot = {
  trustDomain: 'example.test',
  keys: async (spiffeId) => spiffeId === 'spiffe://example.test/pkg.principal'
    ? [{ kid: 'k1', publicKeyPem, status: 'active', revocationEpoch: 0 }] : [],
  authority: async () => undefined,
};
const scope = { tenantId: 'tenant-x', workspaceId: 'workspace-x' };
// Sorted-key JSON is the JCS form of these ASCII-only literals.
const jcs = (value) => JSON.stringify(value, (_key, item) => item !== null && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item);
const carrier = (id, rights) => {
  const actor = { instance: 'pkg:principal', role: 'PRINCIPAL', scope: 'workspace-x' };
  const body = { expiresAt: '2099-01-01T00:00:00.000Z', id: 'mandate:' + id, instance: 'pkg:worker', kind: 'MANDATE', rights, role: 'AGENTS', scope: 'workspace-x' };
  const unsigned = { actor, artifactKind: 'MANDATE', body, createdAt: '2026-11-01T00:00:00.000Z', id: 'envelope:' + id, protocol: 'sentropic.h2a', type: 'event', version: '0.1' };
  const bytes = jcs(unsigned);
  const signatures = [{ alg: 'ed25519', by: 'pkg:principal', value: sign(null, Buffer.from(bytes, 'utf8'), privateKey).toString('base64') }];
  return { envelopeDigest: 'sha256:' + sha256(bytes), wireEnvelope: { ...unsigned, signatures } };
};
const text = 'packed session turn';
const event = {
  schemaVersion: 'engram.session-event/v1',
  idempotencyKey: deriveSessionFrontIdempotencyKey({ sourceKind: 'session-entry', sourceId: 'a/entry-1' }),
  ...scope, sessionPseudoId: 'sess_pseudo:' + sha256('session/a').slice(0, 32), derivedWorktreeId: 'wt:' + sha256('worktree'),
  cloneId: 'clone-pkg', actorPseudoId: 'actor_pseudo:0a1b2c3d', mandateRef: null, purposeRef: 'memory.capture.session/v1',
  retention: { derivative_rule: 'retain' }, occurredAt: NOW,
  payload: { kind: 'speech_turn', speakerRole: 'assistant', hostId: 'codex', deliveryPath: 'push-hook',
    sessionCitation: { sessionId: 'a', entryId: 'entry-1', ordinal: 1, contentDigest: 'sha256:' + sha256(text) },
    boundedTurnText: text, triggerTurnSweep: false },
  authorization: { credential: 'credential-pkg' }, deadlineAt: '2026-11-14T20:00:30.000Z',
};
const dir = mkdtempSync(join(tmpdir(), 'cm-pkg-memory-service-'));
const open = async () => {
  const service = await createMemoryService({
    modules: createClusterMeshModules(), trustRoot, ...scope, scopeRef: 'scope-x', storeId: 'store-x', fenceId: 'fence-x',
    sessionDb: openSqliteSessionDb({ path: join(dir, 'session.db'), scope, principalId: 'memory-service' }),
    mode: 'embedded-local', remote: { probe: async () => {} }, drainUnit: async () => {}, audit: () => {}, clock: () => NOW,
  });
  const router = service.module.createRouter({ context: {}, receipts: {} });
  const header = Buffer.from(jcs(carrier('agent', ['memory:capture'])), 'utf8').toString('base64url');
  return { service, post: async () => {
    const response = await router.request('/v1/session-front/ingest', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentropic-h2a-mandate': header }, body: JSON.stringify(event) });
    return { status: response.status, body: await response.json() };
  } };
};
try {
  let opened = await open();
  const refused = await opened.post();
  await opened.service.enrollment.set({ enrolled: true, idempotencyKey: 'opt-in-1', reasonRef: 'pkg:request' }, { carrier: carrier('owner', ['memory:lifecycle']) });
  const recorded = await opened.post();
  await opened.service.close();
  opened = await open();
  const replayed = await opened.post();
  const ordinal = await opened.service.sessionFront.ingestedOrdinal('a');
  await opened.service.close();
  console.log(JSON.stringify({ refused, recorded, replayed, ordinal }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`;

// The installed command, in a temporary account: the service starts through its link and its doctor answers.
const COMMAND_PROBE = `
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const home = mkdtempSync(join(tmpdir(), 'cm-pkg-command-'));
const bin = join(home, 'bin');
mkdirSync(bin);
// BusyBox has no --pdeathsig; the unit runs where util-linux gives it.
if (spawnSync('setpriv', ['--pdeathsig', 'TERM', '--', 'true']).status !== 0) {
  writeFileSync(join(bin, 'setpriv'), '#!/bin/sh\\nshift 3\\nexec "$@"\\n', { mode: 0o755 });
}
// The service needs a known disk and a machine id. A container has neither: only these two reads are answered for it.
const asMachine = join(home, 'as-machine.mjs');
writeFileSync(asMachine, "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const { readFileSync, statfsSync } = fs; fs.statfsSync = (path) => ({ ...statfsSync(path), type: 0xef53 }); fs.readFileSync = (path, ...rest) => (path === '/etc/machine-id' ? 'a1'.repeat(16) : readFileSync(path, ...rest)); syncBuiltinESMExports();");
const machine = [0xef53, 0x58465342, 0x9123683e, 0xf2f52010].includes(statfsSync(home).type) && existsSync('/etc/machine-id') && readFileSync('/etc/machine-id', 'utf8').trim().length === 32 ? [] : ['--import', asMachine];
const env = { HOME: home, PATH: bin + ':' + process.env.PATH, XDG_RUNTIME_DIR: join(home, 'run'), XDG_STATE_HOME: join(home, 'state') };
const command = join(process.cwd(), 'node_modules/.bin/cluster-mesh');
const run = (...args) => { const { status, stdout, stderr } = spawnSync(process.execPath, [...machine, command, ...args], { env, encoding: 'utf8', input: '{}' }); return { status, stdout, stderr }; };
const stopped = run('doctor');
const service = spawn(process.execPath, [...machine, command, 'serve'], { env, stdio: 'ignore' });
const ended = new Promise((resolve) => service.once('exit', resolve));
try {
  let running = run('doctor');
  for (let tries = 0; running.status !== 0 && tries < 100; tries += 1) { await delay(100); running = run('doctor'); }
  const hook = run('memory', 'hook', '--cli', 'codex');
  const memory = run('memory', 'status');
  service.kill('SIGTERM');
  const root = 'node_modules/@sentropic/cluster-mesh/';
  console.log(JSON.stringify({ stopped, running, hook, memory, exit: await ended,
    files: ['assets/local/sentropic-mesh.service', 'assets/local/sentropic-remote.service', 'assets/memory-host/opencode-plugin.js', 'docs/memory-workstation.md'].map((path) => existsSync(root + path)) }));
} finally {
  service.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
}
`;

describe.skipIf(!enabled)('packed memory service with the installed Engram peer', () => {
  it('should journal once across a restart from the packed compose/memory subpath', () => {
    const dir = fixtureDir('latest');
    const engram = JSON.parse(readFileSync(join(dir, 'node_modules/@sentropic/engram/package.json'), 'utf8')) as { version: string };
    expect(engram.version).toMatch(/^0\.38\./u);
    const run = runNode(dir, SERVICE_PROBE);
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(run.stdout.trim().split('\n').pop()!) as Record<string, { body: Record<string, unknown> }>;
    expect(report).toMatchObject({
      refused: { status: 403, body: { error: { code: 'memory_journal_disabled', retriable: false } } },
      recorded: { status: 200, body: { ok: true, status: 'recorded', cursor: '1' } },
      replayed: { status: 200, body: { ok: true, status: 'duplicate_exact', eventRecordId: report.recorded!.body.eventRecordId } },
      ordinal: 1,
    });
    // A real node process on the packed dist with fsynced commits (see types-and-bundlers.spec.ts).
  }, 60_000);

  it('should install the cluster-mesh command, whose doctor answers for a running service', () => {
    const run = runNode(fixtureDir('latest'), COMMAND_PROBE);
    expect(run.status, run.stderr).toBe(0);
    const { stopped, running, hook, memory, exit, files } = JSON.parse(run.stdout.trim().split('\n').pop()!);
    expect(stopped).toMatchObject({ status: 1, stdout: expect.stringContaining('error service: local-socket-missing') });
    expect(running, running.stdout).toMatchObject({ status: 0 });
    expect(running.stdout.trim().split('\n')).toEqual(['ok    state folder', 'ok    runtime folder', 'ok    service', 'ok    memory', 'off   messaging', 'ok    memory socket']);
    expect(hook).toEqual({ status: 0, stdout: '{}', stderr: '' });
    expect(memory).toMatchObject({ status: 0, stdout: expect.stringContaining('Service: process') });
    expect({ exit, files }).toEqual({ exit: 0, files: [true, true, true, true] });
  }, 60_000);

  it('should refuse the service without the optional Engram peer and keep the namespace module and the h2a host exports usable', () => {
    const run = runNode(fixtureDir('bare'), `
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClusterMeshModules, createH2AMemoryHostAdapterV1, H2A_MEMORY_REGISTRY_ENTRY } from '@sentropic/cluster-mesh';
import { createDegradedMemoryNamespaceModule, createMemoryService, openSqliteSessionDb } from '@sentropic/cluster-mesh/compose/memory';
const scope = { tenantId: 'tenant-x', workspaceId: 'workspace-x' };
const dir = mkdtempSync(join(tmpdir(), 'cm-pkg-memory-bare-'));
const sessionDb = openSqliteSessionDb({ path: join(dir, 'session.db'), scope, principalId: 'memory-service' });
const outcome = await createMemoryService({ modules: createClusterMeshModules(), sessionDb, ...scope, scopeRef: 'scope-x',
  storeId: 'store-x', fenceId: 'fence-x', mode: 'embedded-local', remote: { probe: async () => {} }, drainUnit: async () => {},
  audit: () => {}, trustRoot: { trustDomain: 'example.test', keys: async () => [], authority: async () => undefined } }).then(() => 'opened', (error) => error.reason ?? error.message);
await sessionDb.close();
rmSync(dir, { recursive: true, force: true });
const unbound = await createH2AMemoryHostAdapterV1({ hostBindingRef: 'host-memory' }).then(() => 'opened', (error) => error.code);
const { publisher, assets: [asset] } = H2A_MEMORY_REGISTRY_ENTRY;
const root = 'node_modules/@sentropic/cluster-mesh/';
const pinned = createHash('sha256').update(readFileSync(root + asset.path)).digest('hex') === asset.sha256
  && publisher.packageVersion === JSON.parse(readFileSync(root + 'package.json', 'utf8')).version;
console.log(JSON.stringify({ outcome, degraded: typeof createDegradedMemoryNamespaceModule, unbound, pinned }));
`);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout.trim().split('\n').pop()!)).toEqual({ outcome: 'not_installed', degraded: 'function', unbound: 'memory_host_unbound', pinned: true });
  }, 60_000);
});
