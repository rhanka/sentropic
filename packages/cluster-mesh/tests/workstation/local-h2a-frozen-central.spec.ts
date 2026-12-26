import { execFile, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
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
const runNode = promisify(execFile);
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
it.skipIf(unsupported).each(['stays frozen', 'resumes during probing', 'uses the default ping budget'])(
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
      const options = { directory, root, physicalPrefix: root, fallbackEntry, environment, logPath,
        startupBudgetMs: 2_500, probeOptions: budget };
      const initial = await launchCentral(options);
      const owner = [...children.keys()].find(child => child.pid === initial.marker.pid)!;
      const observed = readMarkerObservation(markerPath)!;
      const authority = { frame: currentIdentity(), stateDirectory: directory };
      if (scenario === 'uses the default ping budget') {
        for (const recovers of [true, false]) {
          let calls = 0, elapsed = 0;
          const failed = { kind: 'ambiguous' };
          const replacement = await launchCentral({
            ...options,
            probeOptions: { loadSource: () => ({ oneMinute: 1, cpuCount: 1 }), pingBackoffMs: 0,
              ping: async (_endpoint: string, timeout: number) => {
                if (++calls === 1) return failed; // Unlocked reuse check.
                if (recovers && elapsed + timeout >= 20_000) {
                  elapsed = 20_000;
                  return { kind: 'generation', generation: initial.marker.generation };
                }
                elapsed += timeout;
                return failed;
              } },
            evictionOptions: { ping: async () => failed, killProcess(pid, signal) {
              expect(pid).toBe(owner.pid);
              owner.kill(signal);
            } },
          });
          expect(replacement.reused).toBe(recovers);
          expect(elapsed).toBe(recovers ? 20_000 : 24_000);
          expect(replacement.marker.generation === initial.marker.generation).toBe(recovers);
        }
        return;
      }
      const probe = () => probeOwnerHealth(markerPath, observed, authority, budget);
      expect((await probe()).status).toBe('healthy');
      const frozenAt = Date.now();
      expect(owner.kill('SIGSTOP')).toBe(true);
      const recovers = scenario === 'resumes during probing';
      if (!recovers) expect((await probe()).status).toBe('unresponsive');
      const { stdout } = await runNode(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import childProcess from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        import { installMachineId } from ${JSON.stringify(new URL('./fixtures/machine-id.mjs', import.meta.url).href)};
        import { centralMcpPing, currentIdentity, ownerLiveness } from '${handover}admission.js';
        installMachineId();
        const children = new Map(), spawn = childProcess.spawn;
        let stopping = false;
        childProcess.spawn = (...args) => {
          assert.ok(!stopping);
          const child = spawn(...args);
          children.set(child, new Promise(resolve => child.once('close', resolve)));
          return child;
        };
        syncBuiltinESMExports();
        async function cleanup() {
          stopping = true;
          for (const child of children.keys()) {
            child.ref();
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }
          await Promise.all(children.values());
        }
        // Clean up detached fixtures even if an unref'd await lets Node exit early.
        process.once('beforeExit', cleanup);
        process.once('SIGTERM', async () => { await cleanup(); process.exit(1); });
        const { launchCentral } = await import('${handover}launch.js');
        const options = ${JSON.stringify(options)};
        const owner = ${JSON.stringify({ pid: owner.pid, processIdentity: initial.marker.processIdentity })};
        // The unlocked reuse ping has no preclaim listener to keep Node alive.
        const fetch = globalThis.fetch;
        if (!${recovers}) globalThis.fetch = (_url, { signal }) => {
          globalThis.fetch = fetch;
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        };
        const signals = [];
        let pings = 0;
        const signalOwner = (pid, signal) => {
          assert.equal(pid, owner.pid);
          assert.equal(ownerLiveness(owner, currentIdentity()), 'alive');
          process.kill(pid, signal);
        };
        launchCentral({
          ...options,
          probeOptions: { ...options.probeOptions, ping: async (endpoint, timeout) => {
            const reply = await centralMcpPing(endpoint, timeout);
            // The first ping is unlocked. Resume after the first locked attempt.
            if (${recovers} && ++pings === 2) {
              assert.equal(reply.kind, 'ambiguous');
              signalOwner(owner.pid, 'SIGCONT');
            }
            return reply;
          } },
          evictionOptions: { sigtermWaitMs: 100, killProcess(pid, signal) {
            signalOwner(pid, signal);
            signals.push(signal);
          } }
        }).then(async result => {
          const answer = await centralMcpPing(result.marker.endpoint, 800);
          assert.deepEqual([...children.keys()].map(child => child.pid), result.reused ? [] : [result.spawnedPid]);
          console.log(JSON.stringify({ result, answer, pings, signals, elapsed: Date.now() - ${frozenAt} }));
        }).finally(cleanup);
      `], { cwd: root, env: environment, timeout: 6_000 });
      expect(stdout, 'standalone relauncher exited before producing a verdict').not.toBe('');
      const { result, answer, pings, signals, elapsed } = JSON.parse(stdout);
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
