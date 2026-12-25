/**
 * Real processes around a `RemoteAgentSandbox`: the `up` command and the
 * detached worker it spawns, both running the compiled sources. Only the
 * transport is fake: an in-memory broker that refuses every handshake with a
 * retryable `recovery-required`. No socket to any host is opened.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { procStartInfo } from '../../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import type { RemoteAgentSandbox } from './remote-agent-sandbox.js';

export interface UpRun {
  /** `null` when `up` had not returned by the deadline (it is then killed). */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RemoteAgentProcesses {
  up(options?: { readonly deadlineMs?: number; readonly workerEnv?: Record<string, string> }): Promise<UpRun>;
}

/** A zombie has ended: a container may have no process that reaps orphans. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return procStartInfo(pid)?.state !== 'Z';
}

/** `dist` is the directory `emitRemoteAgent` returned. */
export function remoteAgentProcesses(sandbox: RemoteAgentSandbox, dist: string): RemoteAgentProcesses {
  const module = (name: string) => JSON.stringify(pathToFileURL(join(dist, name)).href);
  const workerEntry = join(sandbox.base, 'worker.mjs');
  writeFileSync(
    workerEntry,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.FIXTURE_MACHINE_ID !== undefined) {
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...args) => path === "/etc/machine-id" ? process.env.FIXTURE_MACHINE_ID : read(path, ...args);
  syncBuiltinESMExports();
}
// A slow disk, for the specs that need the worker to be inside a write.
const slow = Number(process.env.FIXTURE_FSYNC_MS ?? 0);
if (slow > 0) {
  const real = fs.fsyncSync, cell = new Int32Array(new SharedArrayBuffer(4));
  fs.fsyncSync = (fd) => { Atomics.wait(cell, 0, 0, slow); return real(fd); };
  syncBuiltinESMExports();
}
const { productionUpWiring } = await import(${module('cli-up-runner.js')});
const { runRemoteRunnerWorkerCli } = await import(${module('runner-worker.js')});
const address = { root: ${JSON.stringify(sandbox.root)}, configDir: ${JSON.stringify(sandbox.configDir)}, env: process.env };
if (process.env.FIXTURE_DOWN_BEFORE_BIND) {
  const { runRemoteControlVerb } = await import(${module('service.js')});
  if (!runRemoteControlVerb('down', address).ok) throw new Error('down was not confirmed');
}
const refusal = Buffer.from(JSON.stringify({ v: 1, t: 'err', ch: 0, s: 1, code: 'recovery-required', retryable: true }));
const head = Buffer.alloc(4);
head.writeUInt32BE(refusal.length);
const connector = {
  open(_endpoint, handlers) {
    setTimeout(() => handlers.onMessage(Buffer.concat([head, refusal])), 20);
    return { send() {}, close() {} };
  }
};
if (process.env.FIXTURE_LATE_STDERR) setInterval(() => process.stderr.write('late diagnostic\\n'), 50);
await runRemoteRunnerWorkerCli({ ...address, wiring: { ...productionUpWiring(address), connector } });
`,
  );
  // The same sequence as the `h2a remote up` command, which adds `agentRunning`
  // once the worker has confirmed. On a failure the command prints only the
  // message; here the verb's own answer is kept, so a spec can judge it.
  const upEntry = join(sandbox.base, 'up.mjs');
  writeFileSync(
    upEntry,
    `import { startRemoteUpInProcess } from ${module('cli-up-runner.js')};
import { runRemoteControlVerb } from ${module('service.js')};
const address = { root: ${JSON.stringify(sandbox.root)}, configDir: ${JSON.stringify(sandbox.configDir)}, env: process.env };
let pending;
const result = runRemoteControlVerb('up', {
  ...address, isInteractive: true, confirm: 'up',
  startRunner: () => {
    pending = startRemoteUpInProcess({ ...address, runnerWorkerEntry: ${JSON.stringify(workerEntry)} });
    return { ok: true };
  }
});
const started = await pending;
process.stdout.write(JSON.stringify({ ...result, ...(started.ok ? { agentRunning: true } : {}), started }) + '\\n');
process.exitCode = started.ok ? 0 : 1;
`,
  );
  return {
    up: ({ deadlineMs = 15_000, workerEnv = {} } = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [upEntry], {
          env: { ...sandbox.env, ...workerEnv },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += String(chunk)));
        child.stderr.on('data', (chunk) => (stderr += String(chunk)));
        const timer = setTimeout(() => child.kill('SIGKILL'), deadlineMs);
        child.on('error', reject);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      }),
  };
}
