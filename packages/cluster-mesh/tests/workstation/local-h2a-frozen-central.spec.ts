import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  centralMcpPing, currentIdentity, ownerLiveness, probeOwnerHealth, readMarkerObservation
} from '../../src/workstation/local/h2a/runtime/handover/admission.js';
import { launchCentral } from '../../src/workstation/local/h2a/runtime/handover/launch.js';

vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  readFileSync: (await import('./fixtures/machine-id.mjs')).readWithMachineId,
}));

const children = new Map<ChildProcess, Promise<void>>();
// Keep the actual spawn and capture its handle even if startup throws before onSpawn.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      children.set(child, new Promise(resolve => child.once('close', () => resolve())));
      return child;
    }
  };
});

const handover = new URL('../../src/workstation/local/h2a/runtime/handover/', import.meta.url);
const fixture = `
  import { installMachineId } from ${JSON.stringify(new URL('./fixtures/machine-id.mjs', import.meta.url).href)};
  import { randomUUID } from 'node:crypto';
  import { once } from 'node:events';
  import { createServer } from 'node:http';
  import { admitGeneration, currentIdentity, prepareAuthority } from '${handover}admission.js';
  import { checkStartupReservation, markStartupReady } from '${handover}launch.js';
  import { digest } from '${handover}wire.js';
  installMachineId();
  const { FIXTURE_ROOT: root, FIXTURE_STATE: directory } = process.env;
  const identity = currentIdentity();
  const authority = await prepareAuthority({ directory, root, physicalPrefix: root, frame: identity });
  const generation = randomUUID();
  const server = createServer((request, response) => {
    response.statusCode = request.url === '/_h2a-central/ping' ? 200 : 404;
    response.end(JSON.stringify({ generation }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const emptyDigest = digest({});
  await admitGeneration(authority, publicationEpoch => {
    checkStartupReservation(directory, process.argv[1], identity);
    return {
      schemaVersion: 2, service: 'h2a-mcp-central', state: 'ready', stateDirectory: directory,
      namespaceId: authority.domain.namespaceId, prefixId: authority.domain.prefixId,
      endpoint: 'http://127.0.0.1:' + server.address().port + '/', endpointMode: 'discovered',
      generation, publicationEpoch, predecessorGeneration: null, root, uid: process.getuid(),
      pid: process.pid, processIdentity: identity, startedAt: new Date(0).toISOString(),
      packageVersion: '0.0.0', buildId: 'fixture', protocol: 2, handoverProtocol: 1,
      handoverCapabilities: { managedImage: false, endpointPinned: false, restrictions: [],
        primitives: [], attachTransfer: false, liveCoordinator: false },
      manifestDigest: emptyDigest, descriptorDigest: emptyDigest, contractDigest: emptyDigest,
      mcpProtocolVersions: ['2025-06-18'], token: randomUUID(), authKeyReference: authority.authKeyReference
    };
  }, () => markStartupReady(directory, identity), { startupCandidate: true });
`;

const budget = { pingAttempts: 2, pingTimeoutMs: 250, pingBackoffMs: 25 };
// Central admission requires Linux, Node 22 or 24, and glibc.
const unsupported = process.platform !== 'linux' || ![22, 24].includes(Number(process.versions.node.split('.')[0])) ||
  !process.report.getReport().header.glibcVersionRuntime;
it.skipIf(unsupported).each(['stays frozen', 'resumes during probing'])(
  'runs the central relauncher when the owner %s', async scenario => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'frozen-central-')));
    try {
      const directory = join(root, 'runtime', 'central');
      const markerPath = join(directory, 'marker.json');
      const logPath = join(directory, 'mcp-central.log');
      const fallbackEntry = join(root, 'central.mjs');
      const environment = {
        HOME: join(root, 'home'), XDG_RUNTIME_DIR: join(root, 'runtime'), TMPDIR: root,
        FIXTURE_ROOT: root, FIXTURE_STATE: directory, H2A_MCP_CENTRAL_QUIET_SCOPE_FALLBACK: '1'
      };
      for (const path of [environment.HOME, environment.XDG_RUNTIME_DIR]) mkdirSync(path, { mode: 0o700 });
      writeFileSync(fallbackEntry, fixture, { mode: 0o600 });
      const signals: NodeJS.Signals[] = [];
      const options = { directory, root, physicalPrefix: root, fallbackEntry, environment, logPath,
        startupBudgetMs: 2_500, probeOptions: budget };
      const initial = await launchCentral(options);
      const owner = [...children.keys()].find(child => child.pid === initial.marker.pid)!;
      const observed = readMarkerObservation(markerPath)!;
      const authority = { frame: currentIdentity(), stateDirectory: directory };
      const probe = () => probeOwnerHealth(markerPath, observed, authority, budget);
      expect((await probe()).status).toBe('healthy');
      const frozenAt = performance.now();
      expect(owner.kill('SIGSTOP')).toBe(true);
      const recovers = scenario === 'resumes during probing';
      if (!recovers) expect((await probe()).status).toBe('unresponsive');
      let pings = 0;
      const result = await launchCentral({
        ...options,
        probeOptions: { ...budget, ping: async (endpoint: string, timeout: number) => {
          const reply = await centralMcpPing(endpoint, timeout);
          // The first ping is the unlocked reuse check. Resume after the first locked attempt.
          if (recovers && ++pings === 2) {
            expect(reply.kind).toBe('ambiguous');
            expect(owner.kill('SIGCONT')).toBe(true);
          }
          return reply;
        } },
        evictionOptions: {
          sigtermWaitMs: 100,
          killProcess(pid: number, signal: NodeJS.Signals) {
            expect(pid).toBe(owner.pid);
            expect(owner.kill(signal)).toBe(true);
            signals.push(signal);
          }
        }
      });
      const answer = await centralMcpPing(result.marker.endpoint, 800);
      const elapsed = Math.round(performance.now() - frozenAt);
      expect(answer).toEqual({ kind: 'generation', generation: result.marker.generation });
      expect(result.reused).toBe(recovers);
      if (recovers) {
        expect(pings).toBe(3);
        expect(signals).toEqual([]);
        expect(children.size).toBe(1);
        expect(readMarkerObservation(markerPath)).toEqual(observed);
        expect(ownerLiveness(observed.value, authority.frame)).toBe('alive');
      } else {
        expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
        await expect.poll(() => owner.signalCode, { timeout: 1_000 }).toBe('SIGKILL');
        await children.get(owner);
        expect(ownerLiveness(observed.value, authority.frame)).toBe('dead');
        expect(result.marker.generation).not.toBe(initial.marker.generation);
        expect(result.marker.pid).toBe(result.spawnedPid);
        expect(children.size).toBe(2);
        expect(readFileSync(logPath, 'utf8')).toContain(`evicted unresponsive owner pid=${owner.pid} generation=${initial.marker.generation} signal=SIGKILL`);
      }
      console.info(`${scenario}: ${elapsed} ms from SIGSTOP to a verified answer`);
    } finally {
      for (const child of children.keys()) {
        child.ref();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await Promise.all(children.values());
      children.clear();
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000
);
