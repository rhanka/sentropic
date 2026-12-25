import { withHandoff } from '../../src/workstation/conversation/handoff.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runLocalCli } from '../../src/workstation/local/cli.js';
import { LOCAL_MODULE_READY, ModuleProcess, type ModuleLaunch } from '../../src/workstation/local/module-process.js';
import { disableRemoteModule, remoteModule, REMOTE_PAUSED, REMOTE_STANDBY } from '../../src/workstation/local/remote-module.js';
import { clearRemoteRunnerRecord, remoteRunnerSocketPath, sendRemoteRunnerControl, startRemoteRunnerControlServer, writeRemoteRunnerRecord }
  from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import * as remoteService from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { automaticStartEnabled, disarmRemote } from '../../src/workstation/local/remote-setting.js';
import { serveLocal, type LocalService } from '../../src/workstation/local/service.js';
import { enableRemoteControlServing, readRemoteControlServingState, resolveShareServingStatePath }
  from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { resolveShareAllowlistFilePath, setShareOptIn, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { pairedBox } from './fixtures/auto-start.js';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, default: fs, statfsSync: (path: string) => path === '/dev/shm' ? fs.statfsSync(path) : { type: 0xef53 },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      const stat = fs.lstatSync(...args);
      if (stat && 'ctimeNs' in stat && String(args[0]).includes('remote.json.stop')) stat.ctimeNs = 1n;
      return stat;
    },
    readFileSync: (path: string, ...rest: []) => path === '/etc/machine-id' ? 'ab'.repeat(16) : fs.readFileSync(path, ...rest) };
});

class Child extends EventEmitter {
  readonly signals: string[] = [];
  constructor(readonly pid: number) { super(); }
  kill(signal: string) {
    this.signals.push(signal);
    queueMicrotask(() => this.emit('exit', 0));
  }
}

function setup() {
  const box = pairedBox();
  const runtime = mkdtempSync(join(tmpdir(), 'cm-'));
  onTestFinished(() => rmSync(runtime, { recursive: true, force: true }));
  // Even on noexec /dev/shm, X_OK follows the link to Node. Only the fake spawn sees the path.
  for (const path of [box.base, box.root]) symlinkSync(process.execPath, join(path, 'h2a'));
  Object.assign(box.env, { PATH: box.base, XDG_RUNTIME_DIR: runtime, H2A_ROOT: '/wrong', SECRET: 'outside' });
  const children: Child[] = [];
  const launches: ModuleLaunch[] = [];
  function spawn(launch: ModuleLaunch, ipc: boolean) {
    if (!ipc) throw new Error('missing parent pipe');
    launches.push(launch);
    const child = new Child(300 + children.length);
    children.push(child);
    queueMicrotask(() => child.emit('message', LOCAL_MODULE_READY));
    return child;
  }
  const env = box.env;
  const uid = process.getuid!();
  async function login(check: (service: LocalService) => Promise<void>) {
    const controller = new AbortController();
    let ready!: (service: LocalService) => void;
    const started = new Promise<LocalService>(resolve => { ready = resolve; });
    const done = serveLocal({ env, uid, stop: controller.signal, onReady: ready, modules: [remoteModule(env)], spawnModule: spawn });
    try {
      const service = await Promise.race([started, done]);
      if (!service) throw new Error('service did not start');
      await check(service);
    } finally { controller.abort(); await done; }
  }
  return { box, children, launches, spawn, login, env, uid };
}

it('reports a non-executable host at activation and in service status before spawning', async () => {
  const { box, children, login, env, uid } = setup();
  env.PATH = box.configDir;
  writeFileSync(join(env.PATH, 'h2a'), '', { mode: 0o600 });
  await login(async () => {
    const message = await box.enable();
    const lines: string[] = [];
    expect(await runLocalCli(['status'], { env, uid, out: line => lines.push(line) })).toBe(0);
    expect(lines).toContainEqual(expect.stringMatching(/^remote: enabled, restarting, .*reason remote-host-missing$/));
    expect(children).toHaveLength(0);
    expect(message).toContain('restarting, reason remote-host-missing');
    expect(message).toContain("h2a is executable on the user service's PATH");
  });
});

it('only a confirmed terminal arms the service, login restarts it independently and one disable ends it', async () => {
  const { box, children, login, launches, env, uid } = setup();
  await login(async service => {
    await expect(service.enable('remote')).rejects.toThrow('remote-terminal-required');
    expect(children).toHaveLength(0);
    expect(await box.enable()).toContain('serving');
    await service.enable('remote');
    expect(children).toHaveLength(1);
    expect(launches[0].args).toEqual([join(box.base, 'h2a'), 'remote', '__auto-start']);
    for (const key of ['SECRET', 'H2A_REMOTE_ENDPOINT', 'H2A_MCP_CENTRAL', 'H2A_ROOT']) expect(launches[0].env[key]).toBeUndefined();
  });
  expect(children[0].signals).toEqual(['SIGTERM']);
  env.PATH = box.root;
  await login(async () => {
    expect(launches[1].args[0]).toBe(join(box.root, 'h2a'));
    expect(await runLocalCli(['disable', 'remote'], { env, uid, out() {} })).toBe(0);
    expect(children[1].signals).toEqual(['SIGTERM']);
    expect(automaticStartEnabled(env)).toBe(false);
  });
  await login(async () => { expect(children).toHaveLength(2); });
});

it.each(['crash', 'standby', 'disabled', 'permanent'])('decides the fate of a %s without another supervisor', async cause => {
  const { box, children, spawn } = setup();
  await box.enable();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const module = new ModuleProcess(remoteModule(box.env), spawn);
  try {
    module.start();
    await Promise.resolve();
    expect(module.status()).toMatchObject({ state: 'serving', pid: 300 });
    children[0].emit('exit', cause === 'standby' ? REMOTE_STANDBY : cause === 'permanent' ? REMOTE_PAUSED : 1);
    await Promise.resolve();
    if (cause === 'disabled') expect(remoteService.runRemoteControlVerb('down', box).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(children).toHaveLength(['crash', 'standby'].includes(cause) ? 2 : 1);
    disarmRemote(box.env);
    await module.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally { await module.stop(); vi.useRealTimers(); }
});

it.each(['intact', 'corrupt', 'corrupt with unreadable stop address', 'throwing'])('one disable reaches a detached worker when the switch is %s', async state => {
  const box = pairedBox();
  await box.enable();
  const record = { runnerId: 'already-present', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const handle = vi.fn(async () => ({ ok: true as const, op: 'stop' as const, running: false, ...record }));
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle });
  if (!control.ok) throw new Error(control.reason);
  try {
    expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    if (state.startsWith('corrupt')) writeFileSync(box.setting, '{broken');
    if (state === 'throwing') {
      const settings = await import('../../src/workstation/local/remote-setting.js');
      vi.spyOn(settings, 'cancelAutomaticStart').mockImplementationOnce(() => { throw new Error('fault'); });
    }
    const damaged = state === 'corrupt with unreadable stop address';
    if (damaged) writeFileSync(box.setting + '.stop', '{broken');
    const stopped = vi.fn(async () => {});
    const result = disableRemoteModule(box.env, stopped);
    if (damaged) await expect(result).rejects.toThrow('remote-stop-unconfirmed');
    else await result;
    expect(stopped).toHaveBeenCalledOnce();
    const reason = state === 'throwing' ? 'revocation-ack-unconfirmed' : 'down';
    expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason });
    expect(handle).toHaveBeenCalledExactlyOnceWith({ op: 'stop', reason: 'down', runnerId: record.runnerId });
    expect(automaticStartEnabled(box.env)).toBe(false);
  } finally { control.server.close(); }
});

it.each(['running', 'stopped'])('disable reports no stop while a worker opened by hand may still run (service %s)', async service => {
  const { login, env, uid } = setup();
  const err: string[] = [];
  const disable = () => runLocalCli(['disable', 'remote'], { env, uid, out() {}, err: line => err.push(line) });
  async function check() {
    expect(writeRemoteRunnerRecord({ env }, { runnerId: 'by-hand', socketPath: '/unused', pid: process.pid })).toBe(true);
    expect(await disable()).toBe(1);
    expect(err).toEqual([expect.stringMatching(/^Failed: remote-stop-unconfirmed .*h2a remote down/)]);
    clearRemoteRunnerRecord({ env });
    expect(await disable()).toBe(0);
  }
  await (service === 'running' ? login(check) : check());
});

it('a second disable checks the original custom worker address after an unconfirmed stop', async () => {
  const box = pairedBox();
  await box.enable();
  expect(writeRemoteRunnerRecord(box, { runnerId: 'live', socketPath: '/unused', pid: process.pid })).toBe(true);
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  expect(automaticStartEnabled(box.env)).toBe(false);
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  expect(existsSync(box.setting + '.stop')).toBe(true);
  expect(existsSync(box.setting + '.stop.bak')).toBe(true);
  clearRemoteRunnerRecord(box);
  await disableRemoteModule(box.env);
  expect(existsSync(box.setting + '.stop')).toBe(false);
  expect(existsSync(box.setting + '.stop.bak')).toBe(false);
});

it("a socket bound before publication refuses the previous runner's stop", async () => {
  const box = pairedBox();
  const record = { runnerId: 'A', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const handle = vi.fn(() => ({ ok: true as const, op: 'stop', running: false }));
  const control = await startRemoteRunnerControlServer({ ...box, ...record, runnerId: 'B', handle });
  if (!control.ok) throw new Error(control.reason);
  try {
    expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    const send = () => sendRemoteRunnerControl({ ...box, timeoutMs: 1000 }, { op: 'stop', reason: 'down' });
    expect(await send()).toMatchObject({ ok: false, reason: 'runner-changed' });
    expect(handle).not.toHaveBeenCalled();
    expect(writeRemoteRunnerRecord(box, { ...record, runnerId: 'B' })).toBe(true);
    expect(await sendRemoteRunnerControl({ ...box, timeoutMs: 1000 }, { op: 'stop', reason: 'down', runnerId: 'A' }))
      .toMatchObject({ ok: false, reason: 'runner-changed' });
    expect(await send()).toMatchObject({ ok: true });
    expect(handle).toHaveBeenCalledExactlyOnceWith({ op: 'stop', reason: 'down', runnerId: 'B' });
  } finally { control.server.close(); }
});

it.each(['published', 'slot only', 'during reply'])('preserves successor access (%s)', async phase => {
  const box = pairedBox();
  const expectedRunner = { runnerId: 'A', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const retire = vi.spyOn(remoteService, 'retireRunnerAuthority');
  let stamp: ReturnType<typeof shareStoreStamp> | undefined;
  function replace() {
    if (phase !== 'slot only') expect(writeRemoteRunnerRecord(box, { ...expectedRunner, runnerId: 'B' })).toBe(true);
    enableRemoteControlServing(box.root);
    expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    stamp = shareStoreStamp(box);
    retire.mockClear();
  }
  const control = await startRemoteRunnerControlServer({ ...box, ...expectedRunner, handle() {
    replace();
    return { ok: false, op: 'stop', reason: 'socket-error' };
  } });
  if (!control.ok) throw new Error(control.reason);
  const slot = phase === 'slot only' && acquireRunnerLock(box);
  try {
    if (slot && !slot.ok) throw new Error(slot.reason);
    expect(writeRemoteRunnerRecord(box, { ...expectedRunner, pid: slot ? 2147483647 : process.pid })).toBe(true);
    if (phase !== 'during reply') replace();
    const result = await stopDetachedRunner({ ...box, reason: 'down',
      expectedRunner: { ...expectedRunner, pid: slot ? 2147483647 : process.pid } });
    expect(result.stopped).toBe(false);
    expect(readRemoteControlServingState(box.root).serving).toBe(true);
    expect(shareStoreStamp(box)).toBe(stamp);
    expect(retire).not.toHaveBeenCalled();
  } finally { if (slot && slot.ok) slot.handle.release(); control.server.close(); }
});

it.each(['same slot', 'new slot', 'still unpublished'])('disable during worker publication (%s)', async phase => {
  const box = pairedBox();
  await box.enable();
  const record = { runnerId: 'first', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  let slot = acquireRunnerLock(box);
  if (!slot.ok) throw new Error(slot.reason);
  const handle = vi.fn(() => {
    if (slot.ok) slot.handle.release();
    clearRemoteRunnerRecord(box);
    return { ok: true as const, op: 'stop', running: false, ...record };
  });
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle });
  if (!control.ok) throw new Error(control.reason);
  try {
    const attempt = disableRemoteModule(box.env, async () => {
      if (phase === 'new slot' && slot.ok) {
        slot.handle.release();
        slot = acquireRunnerLock(box);
        expect(slot.ok).toBe(true);
      }
      if (phase !== 'still unpublished') expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    });
    if (phase === 'same slot') await attempt;
    else await expect(attempt).rejects.toThrow('remote-stop-unconfirmed');
    expect(handle).toHaveBeenCalledTimes(phase === 'same slot' ? 1 : 0);
    expect(readRemoteControlServingState(box.root).serving).toBe(phase === 'new slot');
  } finally { control.server.close(); if (slot.ok) slot.handle.release(); }
});

it('rechecks an address left by an older disable with no worker and no confirmation', async () => {
  const box = pairedBox();
  await box.enable();
  disarmRemote(box.env);
  const file = resolveShareAllowlistFilePath(box);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, '{broken', { mode: 0o600 });
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
  rmSync(file);
  await disableRemoteModule(box.env);
  expect(existsSync(box.setting + '.stop')).toBe(false);
});

it('disable reports a failed share purge even after the worker exits', async () => {
  const box = pairedBox();
  await box.enable();
  await expect(disableRemoteModule(box.env, async () => {
    mkdirSync(dirname(resolveShareAllowlistFilePath(box)), { recursive: true, mode: 0o700 });
    writeFileSync(resolveShareAllowlistFilePath(box), '{broken', { mode: 0o600 });
  })).rejects.toThrow('remote-stop-unconfirmed');
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  expect(JSON.parse(readFileSync(box.setting + '.stop', 'utf8')).pending).toContain('purge');
  rmSync(resolveShareAllowlistFilePath(box));
  await disableRemoteModule(box.env);
  expect(existsSync(box.setting + '.stop')).toBe(false);
});

it('retries a failed latch using the backup even without a worker', async () => {
  const box = pairedBox();
  await box.enable();
  const latch = resolveShareServingStatePath(box.root);
  mkdirSync(latch, { recursive: true });
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  rmSync(box.setting + '.stop');
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  expect(JSON.parse(readFileSync(box.setting + '.stop.bak', 'utf8')).pending).toContain('latch');
  rmSync(latch, { recursive: true });
  await disableRemoteModule(box.env);
  expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason: 'down' });
  expect(existsSync(box.setting + '.stop.bak')).toBe(false);
});

it('a retry cannot confirm a cancelled handoff until the sender returns', async () => {
  const box = pairedBox();
  await box.enable();
  const store = dirname(resolveShareAllowlistFilePath(box));
  mkdirSync(store, { recursive: true, mode: 0o700 });
  await withHandoff(store, box.root, async current => {
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
    expect(current()).toBe(false);
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
    expect(JSON.parse(readFileSync(box.setting + '.stop', 'utf8')).pending).toContain('handoffs');
    writeFileSync(resolveShareAllowlistFilePath(box), '{broken');
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
    expect(JSON.parse(readFileSync(box.setting + '.stop', 'utf8')).pending).toEqual(['purge', 'handoffs']);
    rmSync(resolveShareAllowlistFilePath(box));
  });
  await disableRemoteModule(box.env);
  expect(existsSync(box.setting + '.stop')).toBe(false);
});

it('confirms a clean stop that drained a cancelled handoff', async () => {
  const box = pairedBox();
  await box.enable();
  const store = dirname(resolveShareAllowlistFilePath(box));
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const record = { runnerId: 'active', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const pin = withHandoff(store, box.root, async current => {
    ready();
    await hold;
    expect(current()).toBe(false);
  });
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle: async () => {
    release();
    await pin;
    return { ok: true, op: 'stop', running: false, ...record };
  } });
  if (!control.ok) throw new Error(control.reason);
  try {
    await started;
    expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    await disableRemoteModule(box.env);
  } finally { release(); control.server.close(); await pin; }
});

it('retires both stop addresses only after confirmation and leaves a later manual start alone', async () => {
  const box = pairedBox();
  await box.enable();
  const markers = () => ['.stop', '.stop.bak'].map(suffix => existsSync(box.setting + suffix));
  await disableRemoteModule(box.env, async () => { expect(markers()).toEqual([true, true]); });
  expect(markers()).toEqual([false, false]);
  expect(writeRemoteRunnerRecord(box, { runnerId: 'later', socketPath: '/unused', pid: process.pid })).toBe(true);
  await disableRemoteModule(box.env);
});

it('a slow disable preserves replacement recovery files with the same timestamp', async () => {
  const box = pairedBox();
  await box.enable();
  const attempt = disableRemoteModule(box.env, async () => {
    for (const suffix of ['.stop', '.stop.bak']) renameSync(box.setting + suffix, box.setting + suffix + '.old');
    await box.enable();
    disarmRemote(box.env);
  });
  await expect(attempt).rejects.toThrow('remote-stop-unconfirmed');
  for (const suffix of ['.stop', '.stop.bak']) expect(existsSync(box.setting + suffix)).toBe(true);
});

it('never stops a later manual worker that appeared while the owned worker was stopping', async () => {
  const box = pairedBox();
  await box.enable();
  const record = { runnerId: 'later', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const handle = vi.fn(async () => ({ ok: true as const, op: 'stop' as const, running: false, ...record }));
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle });
  if (!control.ok) throw new Error(control.reason);
  try {
    const result = disableRemoteModule(box.env, async () => {
      expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    });
    await expect(result).rejects.toThrow('remote-stop-unconfirmed');
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
    expect(readRemoteControlServingState(box.root).serving).toBe(true);
    expect(handle).not.toHaveBeenCalled();
    expect(existsSync(box.setting + '.stop')).toBe(true);
  } finally { control.server.close(); }
});
