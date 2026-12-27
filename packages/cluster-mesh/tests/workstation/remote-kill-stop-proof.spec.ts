// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { makeLockRec, procStartInfo } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { readRemoteRunnerRecord, writeRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { reachDetachedRunnerStop } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-verbs.js';
import { readRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { enableRemoteControlServing, readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';

const children: { child: ChildProcess; exited: Promise<unknown> }[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const { child, exited } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const childScript = `
  const { createServer } = require('node:net');
  const { readSync } = require('node:fs');
  const [path, mode] = process.argv.slice(1);
  const request = JSON.stringify({ op: 'stop', reason: 'kill' });
  const exitSoon = () => setTimeout(() => process.exit(0), 75);
  createServer({ pauseOnConnect: true }, socket => {
    if (mode !== 'reset') {
      socket.setEncoding('utf8');
      let buffered = '';
      socket.on('data', chunk => {
        buffered += chunk;
        if (!buffered.endsWith('\\n')) return;
        if (buffered.trim() !== request) process.exit(1);
        process.send('stop');
        if (mode === 'silent') return;
        if (mode === 'answer') {
          socket.end(JSON.stringify({ ok: true, op: 'stop', running: false }) + '\\n', exitSoon);
        } else if (mode === 'restart') {
          process.once('message', () => { socket.end(); exitSoon(); });
        } else {
          socket.end();
        }
      });
      socket.resume();
      return;
    }
    // Leave the newline unread in the kernel so close resets the Unix stream.
    const bytes = Buffer.alloc(request.length);
    let offset = 0;
    function readOrder() {
      try { offset += readSync(socket._handle.fd, bytes, offset, bytes.length - offset); }
      catch (err) { if (err.code !== 'EAGAIN') throw err; }
      if (offset < bytes.length) return setTimeout(readOrder, 5);
      if (bytes.toString() !== request) process.exit(1);
      socket.destroy();
      exitSoon();
    }
    readOrder();
  }).listen(path, () => process.send('ready'));
`;

function sandbox() {
  const root = mkdtempSync('/dev/shm/stop-proof-');
  dirs.push(root);
  return { root, configDir: root, env: { HOME: root, XDG_CONFIG_HOME: root, XDG_RUNTIME_DIR: root } };
}

async function worker(options: ReturnType<typeof sandbox>, mode: string, runnerId = 'worker') {
  const socketPath = join(options.root, runnerId + '.sock');
  const child = spawn(process.execPath, ['-e', childScript, socketPath, mode], {
    env: options.env, detached: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  children.push({ child, exited });
  await Promise.race([once(child, 'message'), exited.then(() => { throw new Error('child exited before ready'); })]);
  chmodSync(socketPath, 0o600);
  const pid = child.pid!;
  const provenance = { ...makeLockRec(runnerId === 'worker' ? 'a'.repeat(32) : 'b'.repeat(32)), pid, start: procStartInfo(pid)?.start ?? null };
  expect(provenance.start).not.toBeNull();
  let requests = 0;
  child.on('message', message => { if (message === 'stop') requests++; });
  return { child, exited, record: { pid, provenance, runnerId, socketPath }, requests: () => requests };
}

it.skipIf(process.platform !== 'linux')('reports proof after a real reset and runner exit', async () => {
  const box = sandbox();
  const original = await worker(box, 'reset');
  expect(writeRemoteRunnerRecord(box, original.record)).toBe(true);

  const result = await reachDetachedRunnerStop('kill', box);
  expect(await original.exited).toEqual([0, null]);
  expect(result).toEqual({
    stopped: true, via: 'none', evidence: 'process-exited',
    response: { ok: false, op: 'stop', reason: 'socket-error', code: 'ECONNRESET' },
  });
});

it.skipIf(process.platform !== 'linux').each([
  ['eof', 'closed-without-answer'],
  ['silent', 'timeout'],
])('ends the original process that stays after %s', async (mode, reason) => {
  const box = sandbox();
  const original = await worker(box, mode);
  // Only a worker that holds the runner lock can be signalled.
  const slot = acquireRunnerLock(box);
  if (!slot.ok) throw new Error(slot.message);
  const lock = JSON.parse(readFileSync(slot.handle.path, 'utf8'));
  const { pid, provenance } = original.record;
  writeFileSync(slot.handle.path, JSON.stringify({ ...lock, pid, provenance: { ...lock.provenance, pid, start: provenance.start } }));
  expect(writeRemoteRunnerRecord(box, { ...original.record, provenance: { ...lock.provenance, pid, start: provenance.start } })).toBe(true);
  const result = await stopDetachedRunner({ ...box, reason: 'kill', timeoutMs: 150 });
  expect(result).toMatchObject({ stopped: true, via: 'signal', evidence: 'process-exited', response: { reason } });
  expect(original.requests()).toBe(1);
  await original.exited;
  expect(original.child.signalCode).toBe('SIGKILL');
});

it.skipIf(process.platform !== 'linux')('leaves the real process at a reused PID alone', async () => {
  const box = sandbox();
  const original = await worker(box, 'reset');
  original.child.kill('SIGTERM');
  await original.exited;
  const replacement = await worker(box, 'eof', 'replacement');
  expect(replacement.record.provenance.start).not.toBe(original.record.provenance.start);
  // Recreate the kernel's PID-reuse observation with two real start times.
  const pid = replacement.record.pid;
  expect(writeRemoteRunnerRecord(box, {
    ...original.record, pid, provenance: { ...original.record.provenance, pid },
    socketPath: replacement.record.socketPath,
  })).toBe(true);
  expect(await reachDetachedRunnerStop('kill', box)).toMatchObject({ stopped: true, evidence: 'process-exited' });
  expect(replacement.requests()).toBe(0);
  expect(replacement.child.signalCode).toBeNull();
});

it.skipIf(process.platform !== 'linux')('waits for the original when a successor publishes before EOF', async () => {
  const box = sandbox();
  const original = await worker(box, 'restart');
  const successor = await worker(box, 'eof', 'successor');
  expect(writeRemoteRunnerRecord(box, original.record)).toBe(true);
  const stop = reachDetachedRunnerStop('kill', box);
  await once(original.child, 'message');
  expect(writeRemoteRunnerRecord(box, successor.record)).toBe(true);
  original.child.send('drop');
  expect(await stop).toMatchObject({ stopped: true, evidence: 'process-exited', response: { reason: 'closed-without-answer' } });
  expect(await original.exited).toEqual([0, null]);
  expect(readRemoteRunnerRecord(box)).toEqual(successor.record);
  expect(successor.requests()).toBe(0);
  expect(successor.child.signalCode).toBeNull();
});

it.skipIf(process.platform !== 'linux')('reports unconfirmed with an unreadable start time', async () => {
  const box = sandbox();
  const original = await worker(box, 'eof');
  const { record } = original;
  enableRemoteControlServing(box.root);
  expect(writeRemoteRunnerRecord(box, { ...record, provenance: { ...record.provenance, start: null } })).toBe(true);
  expect(await reachDetachedRunnerStop('kill', box)).toMatchObject({
    stopped: false, reason: 'unconfirmed', response: { reason: 'closed-without-answer' },
  });
  expect(original.requests()).toBe(1);
  expect(original.child.signalCode).toBeNull();
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
});

it.skipIf(process.platform !== 'linux')('preserves the normal acknowledged stop result', async () => {
  const box = sandbox();
  const original = await worker(box, 'answer');
  expect(writeRemoteRunnerRecord(box, original.record)).toBe(true);
  expect(await reachDetachedRunnerStop('kill', box)).toEqual({
    stopped: true, via: 'socket', response: { ok: true, op: 'stop', running: false },
  });
  expect(await original.exited).toEqual([0, null]);
});
