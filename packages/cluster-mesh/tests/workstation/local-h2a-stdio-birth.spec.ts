import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerProviderEvidence, resetInjectionsForTesting } from '../../src/workstation/local/h2a/inject-ports.js';
import { listPresence } from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { handleSessionOpenAsync } from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { SessionRegistry } from '../../src/workstation/local/h2a/runtime/mcp/sessions.js';
import { runMcpStdio, type RunMcpStdioOptions } from '../../src/workstation/local/h2a/runtime/mcp/stdio.js';
import { resolveLocalRepoBinding } from '../../src/workstation/local/h2a/runtime/onboarding-core.js';
import { verifyConductorRoleProofSync } from '../../src/workstation/local/h2a/runtime/trust/role-proof.js';
import { fixtureCommit } from './fixtures/conductor-seat-store.js';

const proc = vi.hoisted(() => ({
  bootId: 'a1b2c3d4-1122-3344-5566-778899001122',
  machineId: 'a1'.repeat(16),
  birth: new Map<number, () => number | undefined>(),
}));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const read = ((path, ...options) => {
    if (path === '/etc/machine-id') return proc.machineId;
    if (path === '/proc/sys/kernel/random/boot_id') return proc.bootId;
    if (path === '/proc/uptime') return '900.00 0.00\n';
    if (typeof path === 'string' && path.startsWith('/proc/')) {
      const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(path)?.[1]);
      const ticks = proc.birth.get(pid)?.();
      if (ticks !== undefined) return `${pid} (stdio fixture) S 1 ${'0 '.repeat(17)}${ticks} 0\n`;
      throw Object.assign(new Error('fixture proc entry is unreadable'), { code: 'EACCES' });
    }
    return Reflect.apply(fs.readFileSync, fs, [path, ...options]);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync: read }, readFileSync: read };
});

const observed = 112233;
const declared = 987654;
let scratch: string;
const agentPid = 42424242;

beforeEach(() => {
  // The production role proof refuses stores under /tmp and /var/tmp.
  scratch = mkdtempSync('/dev/shm/cm-stdio-birth-');
  vi.stubEnv('HOME', scratch);
  vi.stubEnv('H2A_LOCK_MODE', 'pid');
  proc.birth.clear();
  proc.birth.set(process.pid, () => observed);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0 && (pid === process.pid || pid === agentPid)) return true;
    throw Object.assign(new Error('fixture process is absent'), { code: 'ESRCH' });
  });
});

afterEach(() => {
  resetInjectionsForTesting();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function start(host: string, options: Partial<RunMcpStdioOptions> = {}) {
  const workspaceRoot = join(scratch, 'repo');
  const root = join(scratch, 'store');
  mkdirSync(workspaceRoot);
  fixtureCommit(workspaceRoot);
  const binding = resolveLocalRepoBinding(workspaceRoot, proc.machineId)!;
  const instance = `${host}:fixture:aaaaaaaaaaaa`;
  registerProviderEvidence({
    directProvider: (_root, attachmentId) => ({
      host, cwd: workspaceRoot, sessionClass: 'human', origin: [], launchId: 'fixture',
      attachmentId, attemptId: 'fixture-attempt', agentProcessIdentity: {
        machineId: proc.machineId, bootId: proc.bootId, pidNamespace: '10',
        nsNet: '11', pid: process.pid, startTime: observed,
      },
    }),
  });
  const stdin = new PassThrough();
  const sink = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  const serving = runMcpStdio({
    root, stdin, stdout: sink(), stderr: sink(), workspaceRoot, sessionEnv: {}, host,
    autoOpen: { instance, host, workspace: { id: binding.workspaceId, path: workspaceRoot, host, label: 'fixture' } },
    ...options,
  });
  return {
    root, binding, instance,
    presence: () => listPresence(root, { sweep: false, bootTimeMs: null }),
    async close() { stdin.end(); await serving; },
  };
}

it.each(['muse', 'vibe', 'agy'])('publishes the observed stdio birth for %s', async host => {
  const attachment = start(host, { agentStartTime: declared });
  try {
    expect(attachment.presence()).toEqual([
      expect.objectContaining({ pid: process.pid, startTime: observed, bootId: proc.bootId, providerTransport: 'stdio' }),
    ]);
  } finally {
    await attachment.close();
  }
});

it.each([true, false])('role proof sees the published stamp when procfs is readable (%s)', async readable => {
  if (!readable) proc.birth.delete(process.pid);
  const attachment = start('vibe', { agentStartTime: declared });
  try {
    const [row] = attachment.presence();
    expect(row).toMatchObject({ pid: process.pid, bootId: proc.bootId, providerTransport: 'stdio' });
    expect(row!.startTime).toBe(readable ? observed : undefined);
    expect(row!.providerEvidence).toBeDefined();
    mkdirSync(join(attachment.root, 'governance'), { recursive: true });
    writeFileSync(join(attachment.root, 'governance', 'conductor-claims.jsonl'), JSON.stringify({
      type: 'claim', version: 1, revision: createHash('sha256').digest('hex'), decisionId: 'fixture-claim',
      at: row!.startedAt, workspaceId: attachment.binding.workspaceId, gitCommonDir: attachment.binding.gitCommonDir,
      instance: attachment.instance, sessionId: row!.sessionId, providerEvidence: row!.providerEvidence,
    }) + '\n');
    const proof = verifyConductorRoleProofSync({
      root: attachment.root, instance: attachment.instance, sessionId: row!.sessionId,
      channel: 'mcp', env: {}, bootId: proc.bootId, bootTimeMs: null, machineId: proc.machineId,
    });
    if (readable) expect(proof, JSON.stringify(proof)).toMatchObject({ ok: true, incarnation: { pid: process.pid, startTime: observed } });
    else expect(proof).toEqual({ ok: false, code: 'trust-presence-unproven', message: 'Linux presence lacks pid/startTime/bootId proof' });
  } finally {
    await attachment.close();
  }
});

it.each([false, true])('keeps the captured central shim birth with readable procfs (%s)', async readable => {
  if (readable) proc.birth.set(agentPid, () => observed);
  const attachment = start('agy', { centralAttachment: true, agentPid, agentStartTime: declared });
  try {
    await vi.waitFor(() => {
      expect(attachment.presence()).toEqual([
        expect.objectContaining({ pid: agentPid, providerTransport: 'central' }),
      ]);
    });
    const [row] = attachment.presence();
    expect(row!.startTime).toBe(declared);
  } finally {
    await attachment.close();
  }
});

it.each([undefined, 'replacement'])('keeps the central shim birth when session_open uses ID %s', async sessionId => {
  let server: Parameters<NonNullable<RunMcpStdioOptions['onServer']>>[0] | undefined;
  const attachment = start('agy', {
    centralAttachment: true, agentPid, agentStartTime: declared, onServer: value => { server = value; },
  });
  try {
    await vi.waitFor(() => {
      expect(attachment.presence()).toEqual([expect.objectContaining({ pid: agentPid, startTime: declared })]);
    });
    const [initial] = attachment.presence();
    expect(await handleSessionOpenAsync(server!.sessions, {
      instance: initial.instance, workspace: initial.workspace, sessionId, pid: process.pid, startTime: observed,
    })).toMatchObject({ session: { pid: agentPid, startTime: declared } });
    const [replacement] = attachment.presence();
    expect(attachment.presence()).toHaveLength(1);
    expect(replacement.sessionId).not.toBe(initial.sessionId);
    if (sessionId) expect(replacement.sessionId).toBe(sessionId);
  } finally {
    await attachment.close();
  }
});

it.each([false, true])('ignores declared process fields and reopens when the first observation was readable (%s)', async readable => {
  if (!readable) proc.birth.delete(process.pid);
  let server: Parameters<NonNullable<RunMcpStdioOptions['onServer']>>[0] | undefined;
  const attachment = start('vibe', { autoOpen: undefined, onServer: value => { server = value; } });
  try {
    const args = { instance: attachment.instance, sessionId: 'fixture-open', pid: agentPid, startTime: declared };
    expect(server!.callTool('h2a_session_open', args)).toMatchObject({
      session: { pid: process.pid, sessionId: args.sessionId, ...(readable ? { startTime: observed } : {}) },
    });
    expect(attachment.presence()[0]?.startTime).toBe(readable ? observed : undefined);

    if (readable) proc.birth.delete(process.pid);
    else proc.birth.set(process.pid, () => observed);
    const reconnect = { ...args, sessionId: 'fixture-reconnect' };
    expect(server!.callTool('h2a_session_open', reconnect)).toMatchObject({
      session: { pid: process.pid, sessionId: reconnect.sessionId, ...(!readable ? { startTime: observed } : {}) },
    });
    expect(attachment.presence()).toEqual([expect.objectContaining({ pid: process.pid, sessionId: reconnect.sessionId })]);
    expect(attachment.presence()[0]?.startTime).toBe(readable ? undefined : observed);
    if (!readable) {
      proc.birth.delete(process.pid);
      expect(server!.callTool('h2a_session_open', reconnect)).toMatchObject({
        session: { pid: process.pid, sessionId: reconnect.sessionId },
      });
      expect(attachment.presence()).toEqual([expect.objectContaining({ pid: process.pid, sessionId: reconnect.sessionId })]);
      expect(attachment.presence()[0]).not.toHaveProperty('startTime');
    }
  } finally {
    await attachment.close();
  }
});

it('still refuses an unstamped row owned by another registry', async () => {
  const root = join(scratch, 'foreign');
  const options = { autoHeartbeat: false, observeStartTime: (pid: number) => proc.birth.get(pid)?.() };
  const held = new SessionRegistry(root, options);
  const other = new SessionRegistry(root, options);
  const instance = 'muse:fixture:aaaaaaaaaaaa';
  proc.birth.delete(process.pid);
  await held.openAsync({ instance, sessionId: 'held' });
  proc.birth.set(process.pid, () => observed);
  await expect(other.openAsync({ instance, sessionId: 'other' })).rejects.toThrow('session_concurrent_instance_conflict');
});
