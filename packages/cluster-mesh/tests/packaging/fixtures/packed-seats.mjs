import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { SeatReader } from './node_modules/@sentropic/cluster-mesh/dist/workstation/portfolio/seats.js';
import { claimsFile } from './node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/governance/claims.js';
import { localStorePaths, presenceFile } from './node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/local-files/paths.js';
import { readProcFrame } from './node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/local-files/presence.js';
import { readProcessFrame } from './node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/handover/proc-identity.js';
import { readTrustMachineId, resolveLocalRepoBinding } from './node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/onboarding-core.js';

const base = mkdtempSync('/tmp/packed-seats-');
const socket = join(base, 'keeper.sock');
const terminal = 'h2a-packed-fixture';
const server = createServer();
let tool;
try {
  server.listen(socket);
  await once(server, 'listening');
  const { dev, ino } = statSync(socket);
  const { bootId, pidNamespace, nsNet, machineId, startTime } = readProcessFrame();
  assert.ok(readTrustMachineId(), 'the runner needs a machine identity for Git binding');
  writeFileSync(socket + '.owner', JSON.stringify({ dev, ino, bootId, pidNamespace, startTime, pid: process.pid }), { mode: 0o600 });

  tool = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    child.once('spawn', () => console.log(child.pid));
    process.stdin.resume();
    process.stdin.once('end', () => child.stdin.end());
  `], { env: { ...process.env, H2A_NATIVE_PTY_SESSION: terminal } });
  const ready = once(tool.stdout, 'data').then(([bytes]) => Number(bytes.toString().trim()));
  const ended = once(tool, 'exit').then(() => { throw new Error('Fixture tool ended before publishing its child'); });
  const pid = await Promise.race([ready, ended]);
  const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(base, 'bin');
  const calls = join(base, 'git-calls');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf "git\\n" >> "$SEAT_TEST_CALLS"\nexec "$SEAT_TEST_GIT" "$@"\n', { mode: 0o700 });
  const env = { ...process.env, H2A_NATIVE_SOCKET: socket, PATH: bin + ':' + process.env.PATH, SEAT_TEST_CALLS: calls, SEAT_TEST_GIT: git };
  const gitCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0;
  const rows = Array.from({ length: 60 }, (_, index) => {
    const folder = join(base, 'repo-' + index);
    execFileSync(git, ['init', '-q', folder]);
    execFileSync(git, ['-C', folder, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'repo-' + index]);
    return { sid: 'row-' + index, nativeId: index === 0 ? terminal : 'h2a-empty-' + index, identity: 'fixture',
      pid: tool.pid, folder, labelled: true };
  });
  const root = join(base, 'store');
  const paths = localStorePaths(root);
  mkdirSync(paths.presence, { recursive: true });
  mkdirSync(join(root, 'governance'), { mode: 0o700 });
  const folder = rows[0].folder;
  const { workspaceId, gitCommonDir } = resolveLocalRepoBinding(folder, readTrustMachineId());
  const at = new Date().toISOString();
  const instance = 'claude:fixture:0123456789ab';
  const sessionId = 'fixture-seat';
  const providerEvidence = {
    host: 'claude', cwd: folder, sessionClass: 'human', origin: [], launchId: 'fixture-launch',
    attachmentId: 'fixture-attachment', attemptId: 'fixture-attempt',
    agentProcessIdentity: { pid: tool.pid, bootId, pidNamespace, nsNet, machineId, startTime: readProcFrame(tool.pid, true).startTime },
  };
  writeFileSync(presenceFile(paths, sessionId), JSON.stringify({
    pid, bootId, instance, sessionId, host: 'claude', state: 'live', startTime: readProcFrame(pid, true).startTime,
    startedAt: at, heartbeatAt: at, workspace: { id: workspaceId, path: folder, host: 'claude', label: 'fixture' },
    interests: { scopes: [], negotiations: [] }, subscribedTopics: [], providerTransport: 'stdio', providerEvidence,
    launchContext: { cwd: folder, command: 'fixture', nativePty: { session: terminal, cliPid: tool.pid } },
  }), { mode: 0o600 });
  writeFileSync(claimsFile(root), JSON.stringify({
    version: 1, revision: createHash('sha256').digest('hex'), decisionId: 'fixture-claim', type: 'claim',
    instance, sessionId, at, workspaceId, gitCommonDir, providerEvidence,
  }) + '\n', { mode: 0o600 });

  async function read(reader, inputs) {
    const start = performance.now();
    for (;;) {
      const placements = reader.collect(inputs);
      if ([...placements.values()].filter(row => row.repoId).length === inputs.length) {
        assert.deepEqual([...placements].filter(([, row]) => row.conducts).map(([sid]) => sid), [inputs[0].sid]);
        return performance.now() - start;
      }
      assert.ok(performance.now() - start < 10_000, 'all installed seats must be read within 10 seconds');
      await setTimeout(5);
    }
  }
  async function measure() {
    const reader = new SeatReader(root, env);
    try {
      const cold = await read(reader, rows);
      const coldCalls = gitCalls();
      const warm = await read(reader, rows.map(row => ({ ...row, sid: row.sid + '-again' })));
      assert.equal(gitCalls(), coldCalls, 'the same worker must reuse all 60 bindings');
      return { cold, warm };
    } finally { reader.clear(); }
  }
  const samples = [await measure(), await measure()];
  const limit = Math.min(...samples.map(sample => sample.cold)) * 10;
  console.log(JSON.stringify({ samples, limit }));
  assert.ok(Math.max(...samples.flatMap(({ cold, warm }) => [cold, warm])) <= limit, 'reading exceeded ten times the measured cold start');
} finally {
  if (tool && tool.exitCode === null && tool.signalCode === null) {
    const stopped = once(tool, 'exit');
    tool.stdin.end();
    await stopped;
  }
  server.close();
  rmSync(base, { recursive: true, force: true });
}
