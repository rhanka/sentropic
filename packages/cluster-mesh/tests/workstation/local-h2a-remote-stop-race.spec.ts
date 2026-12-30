import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeLockRec, procStartInfo } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import * as control from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { resolveRunnerLockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const lostReply = { ok: false, op: 'stop', reason: 'socket-error' } as const;
const confirmed = { stopped: true, via: 'socket', response: lostReply };
const unconfirmed = { stopped: false, via: 'none', response: lostReply };
const children: { child: ChildProcess; exited: Promise<unknown> }[] = [];
let sandbox: RemoteAgentSandbox;

beforeEach(() => {
  sandbox = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', sandbox.env.XDG_RUNTIME_DIR);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const { child, exited } of children.splice(0)) {
    child.kill('SIGKILL');
    await exited;
  }
  sandbox.dispose();
});

function publish(pid: number, runnerId: string): void {
  const token = randomBytes(16).toString('hex');
  const provenance = { ...makeLockRec(token), pid, start: procStartInfo(pid)!.start };
  const socketPath = join(sandbox.base, 'unused.sock');
  expect(control.writeRemoteRunnerRecord(sandbox, { runnerId, pid, socketPath, provenance })).toBe(true);
  writeFileSync(resolveRunnerLockPath(sandbox), JSON.stringify({
    pid, hostname: hostname(), startedAt: new Date().toISOString(), token, provenance,
  }), { mode: 0o600 });
}

async function worker(runnerId: string) {
  const child = spawn(process.execPath, ['--max-old-space-size=1500', '-e', 'process.stdin.resume()'], {
    env: sandbox.env, stdio: ['pipe', 'ignore', 'ignore'],
  });
  const exited = once(child, 'exit');
  children.push({ child, exited });
  await once(child, 'spawn');
  publish(child.pid!, runnerId);
  return { child, exited, exit: () => { child.stdin.end(); return exited; } };
}

function stop(reason: string) {
  return stopDetachedRunner({ ...sandbox, reason, commitLocalStateOnly: true });
}

describe.each(['down', 'kill'])('%s after a lost stop reply', reason => {
  it('confirms exit while the address record still exists', async () => {
    const original = await worker('original');
    vi.spyOn(control, 'sendRemoteRunnerControl').mockImplementationOnce(async () => {
      await original.exit();
      expect(control.readRemoteRunnerRecord(sandbox)?.runnerId).toBe('original');
      return lostReply;
    });
    expect(await stop(reason)).toMatchObject(confirmed);
  });

  it('confirms exit after the address record is removed first', async () => {
    const original = await worker('original');
    vi.spyOn(control, 'sendRemoteRunnerControl').mockImplementationOnce(async () => {
      control.clearRemoteRunnerRecord(sandbox, 'original');
      expect(original.child.exitCode).toBeNull();
      void original.exit();
      return lostReply;
    });
    expect(await stop(reason)).toMatchObject(confirmed);
    await original.exited;
  });
});

it('confirms kill when the worker leaves between the identity check and signal delivery', async () => {
  const original = await worker('original');
  vi.spyOn(control, 'sendRemoteRunnerControl').mockResolvedValueOnce(lostReply);
  const signal = vi.spyOn(control, 'killRunnerWorkerProcessGroup').mockImplementationOnce(() => {
    void original.exit();
    return false;
  });
  const outcome = await stop('kill');
  await original.exited;
  expect(signal).toHaveBeenCalledWith(original.child.pid, undefined);
  expect(outcome).toMatchObject(confirmed);
});

it.each([false, true])('leaves a replacement alone when original exit is %s', async originalExited => {
  const original = await worker('original');
  const signal = vi.spyOn(control, 'killRunnerWorkerProcessGroup').mockReturnValue(false);
  vi.spyOn(control, 'sendRemoteRunnerControl').mockImplementationOnce(async () => {
    if (originalExited) await original.exit();
    await worker('replacement');
    return lostReply;
  });
  expect(await stop('kill')).toMatchObject(originalExited ? confirmed : unconfirmed);
  expect(signal).not.toHaveBeenCalled();
  expect(control.readRemoteRunnerRecord(sandbox)?.runnerId).toBe('replacement');
});

it('refuses to signal the caller itself', async () => {
  publish(process.pid, 'self');
  vi.spyOn(control, 'sendRemoteRunnerControl').mockResolvedValueOnce(lostReply);
  const signal = vi.spyOn(control, 'killRunnerWorkerProcessGroup').mockReturnValue(false);
  expect(await stop('kill')).toMatchObject({ ...unconfirmed, refusal: 'own-pid' });
  expect(signal).not.toHaveBeenCalled();
});
