import { withHandoff } from '../../src/workstation/conversation/handoff.js';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runLocalCli } from '../../src/workstation/local/cli.js';
import { LOCAL_MODULE_READY, ModuleProcess, type ModuleLaunch } from '../../src/workstation/local/module-process.js';
import { localServicePaths } from '../../src/workstation/local/paths.js';
import { disableRemoteModule, remoteModule, REMOTE_PAUSED, REMOTE_STANDBY } from '../../src/workstation/local/remote-module.js';
import { clearRemoteRunnerRecord, readRemoteRunnerRecord, remoteRunnerSocketPath, startRemoteRunnerControlServer, writeRemoteRunnerRecord }
  from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { acquireRunnerLock, resolveRunnerLockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { reachDetachedRunnerStop } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-verbs.js';
import { resolveRunnerAuthorityPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { resolveQualifiedClockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import * as mutation from '../../src/workstation/local/h2a/runtime/handover/mutation.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import * as remoteService from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { automaticStartEnabled, disarmRemote, readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { serveLocal, type LocalService } from '../../src/workstation/local/service.js';
import { disableRemoteControlServing, enableRemoteControlServing, readRemoteControlServingState, resolveShareServingStatePath, stopStamp }
  from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, resolveShareAllowlistFilePath, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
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
    const done = serveLocal({ env, uid, stop: controller.signal, onReady: ready, service: 'remote', spawnModule: spawn });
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
    expect(await runLocalCli(['status', 'remote'], { env, uid, out: line => lines.push(line) })).toBe(0);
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

it('runs beside the memory service, which neither starts, lists nor stops Remote', async () => {
  const { box, children, login, env, uid } = setup();
  const controller = new AbortController();
  let listed: string[] = [];
  const mesh = serveLocal({ env, uid, stop: controller.signal, spawnModule: () => { throw new Error('no module'); },
    onReady: service => { listed = Object.keys(service.status().modules); } });
  await vi.waitFor(() => expect(listed).toEqual(['memory', 'messaging']));
  await login(async service => {
    await box.enable();
    expect(Object.keys(service.status().modules)).toEqual(['remote']);
    expect(children).toHaveLength(1);
    controller.abort();
    await mesh;
    expect(service.status().modules.remote.state).toBe('serving');
  });
  const { stateDir } = localServicePaths(env, uid);
  expect(readdirSync(stateDir).filter(name => name.includes('remote'))).toEqual([]);
});

it('stopping the unit keeps the switch and the shares; removing it ends both', async () => {
  const { box, env, uid } = setup();
  await box.enable();
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('kept'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  const unit = join(env.XDG_CONFIG_HOME, 'systemd/user/sentropic-remote.service');
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, '');
  const systemctl = vi.fn(async (_args: readonly string[]) => 0);
  const run = (word: string) => runLocalCli(['remote', word], { env, uid, out() {}, err() {}, systemctl });
  expect(await run('stop')).toBe(0);
  expect(systemctl.mock.calls).toEqual([[['stop', 'sentropic-remote.service']]]);
  expect(automaticStartEnabled(env)).toBe(true);
  expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [{}] } });

  // A stop that is not confirmed removes nothing.
  expect(writeRemoteRunnerRecord(box, { runnerId: 'live', socketPath: '/unused', pid: process.pid })).toBe(true);
  expect(await run('uninstall')).toBe(1);
  expect(systemctl).toHaveBeenCalledOnce();
  expect(existsSync(unit)).toBe(true);
  clearRemoteRunnerRecord(box);

  expect(await run('uninstall')).toBe(0);
  expect(systemctl.mock.calls.slice(1)).toEqual([[['disable', '--now', 'sentropic-remote.service']], [['daemon-reload']]]);
  expect(existsSync(unit)).toBe(false);
  expect(automaticStartEnabled(env)).toBe(false);
  expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
  expect(await run('other')).toBe(2);
});

it.each(['running', 'stopped'])('removing the unit ends the switch and every share (service %s)', async state => {
  const { box, children, login, env, uid } = setup();
  await box.enable();
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('ended'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  const unit = join(env.XDG_CONFIG_HOME, 'systemd/user/sentropic-remote.service');
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, '');
  const lines: string[] = [];
  async function uninstall() {
    expect(await runLocalCli(['remote', 'uninstall'], { env, uid, out: line => lines.push(line), err() {}, systemctl: async () => 0 })).toBe(0);
  }
  await (state === 'running' ? login(uninstall) : uninstall());
  expect(lines.includes('remote: disabled, applied when the service starts')).toBe(state === 'stopped');
  expect(children.map(child => child.signals)).toEqual(state === 'running' ? [['SIGTERM']] : []);
  expect(existsSync(unit)).toBe(false);
  expect(automaticStartEnabled(env)).toBe(false);
  expect(existsSync(box.setting + '.stop')).toBe(false);
  expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason: 'down' });
  expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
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

it.each(['intact', 'corrupt', 'corrupt with unreadable stop address', 'missing'])('one disable reaches a detached worker when the switch is %s', async state => {
  const box = pairedBox();
  await box.enable();
  const record = { runnerId: 'already-present', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const handle = vi.fn(async () => {
    clearRemoteRunnerRecord(box);
    return { ok: true as const, op: 'stop', running: false, ...record };
  });
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle });
  if (!control.ok) throw new Error(control.reason);
  try {
    expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    if (state.startsWith('corrupt')) writeFileSync(box.setting, '{broken');
    if (state === 'missing') rmSync(box.setting);
    if (state === 'corrupt with unreadable stop address') writeFileSync(box.setting + '.stop', '{broken');
    const stopped = vi.fn(async () => {});
    await disableRemoteModule(box.env, stopped);
    expect(stopped).toHaveBeenCalledOnce();
    expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason: 'down' });
    expect(handle).toHaveBeenCalledExactlyOnceWith({ op: 'stop', reason: 'down' });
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

for (const verb of ['down', 'kill'] as const) {
  it.each(['missing', 'stale', 'stale path', 'reused pid', 'published'])(verb + ' reaches the bound socket with a %s record', async state => {
    const box = pairedBox();
    const socketPath = remoteRunnerSocketPath(box);
    const slot = acquireRunnerLock(box);
    if (!slot.ok) throw new Error(slot.reason);
    const handle = vi.fn(() => {
      slot.handle.release();
      return { ok: true as const, op: 'stop', running: false, runnerId: 'B', pid: process.pid };
    });
    const control = await startRemoteRunnerControlServer({ ...box, runnerId: 'B', socketPath, handle });
    if (!control.ok) throw new Error(control.reason);
    try {
      if (state !== 'missing') expect(writeRemoteRunnerRecord(box, {
        socketPath: state === 'stale path' || state === 'reused pid' ? join(box.base, 'unused') : socketPath,
        runnerId: state === 'published' ? 'B' : 'A', pid: state.startsWith('stale') ? 2147483647 : process.pid,
      })).toBe(true);
      const result = await reachDetachedRunnerStop(verb, box);
      expect(handle).toHaveBeenCalledExactlyOnceWith({ op: 'stop', reason: verb });
      expect(result).toMatchObject({ stopped: true, via: 'socket' });
      if (verb === 'kill') expect(remoteService.readRemoteControlKillFlag(box.root).kill).toBe(true);
      else expect(readRemoteControlServingState(box.root).serving).toBe(false);
    } finally { control.server.close(); slot.handle.release(); }
  });
}

it('down closes access if startup reopens serving before the socket goes away', async () => {
  const box = pairedBox();
  const slot = acquireRunnerLock(box);
  if (!slot.ok) throw new Error(slot.reason);
  const control = await startRemoteRunnerControlServer({ ...box, runnerId: 'starting', socketPath: remoteRunnerSocketPath(box), handle() {
    enableRemoteControlServing(box.root);
    writeFileSync(resolveRunnerAuthorityPath(box), 'late authority');
    slot.handle.release();
    return { ok: false, op: 'stop', reason: 'no-runner' };
  } });
  if (!control.ok) throw new Error(control.reason);
  try {
    await reachDetachedRunnerStop('down', box);
    expect.soft(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason: 'down' });
    expect(existsSync(resolveRunnerAuthorityPath(box))).toBe(false);
  } finally { control.server.close(); slot.handle.release(); }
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
    await attempt;
    expect(handle).toHaveBeenCalledOnce();
    expect(readRemoteControlServingState(box.root).serving).toBe(false);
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
  expect(JSON.parse(readFileSync(box.setting + '.stop', 'utf8'))).toEqual({ root: box.root, configDir: box.configDir });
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
  expect(JSON.parse(readFileSync(box.setting + '.stop.bak', 'utf8'))).toEqual({ root: box.root, configDir: box.configDir });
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
    expect(existsSync(box.setting + '.stop')).toBe(true);
    writeFileSync(resolveShareAllowlistFilePath(box), '{broken');
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
    expect(existsSync(box.setting + '.stop.bak')).toBe(true);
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
    clearRemoteRunnerRecord(box);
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

it('a slow disable leaves a later activation in place', async () => {
  const box = pairedBox();
  await box.enable();
  const first = readRemoteSetting(box.env)!;
  await expect(disableRemoteModule(box.env, async () => { await box.enable(); })).rejects.toThrow('remote-stop-unconfirmed');
  const later = readRemoteSetting(box.env);
  expect(later).toBeTruthy();
  expect(later?.id).not.toBe(first.id);
  expect((await box.prepare()).automatic.selected()).toBe(true);
  await disableRemoteModule(box.env);
});

it.each(['record', 'lock', 'both', 'old pending list'])('a retry ignores a crashed worker (%s)', async state => {
  const box = pairedBox();
  await box.enable();
  disarmRemote(box.env);
  if (state === 'old pending list') {
    writeFileSync(box.setting + '.stop', JSON.stringify({ root: box.root, configDir: box.configDir,
      target: { runnerId: 'previous', slot: null }, pending: ['worker'] }));
  }
  const pid = 2147483647;
  if (state !== 'lock') expect(writeRemoteRunnerRecord(box, { runnerId: 'dead', socketPath: '/unused', pid })).toBe(true);
  if (state !== 'record') writeFileSync(resolveRunnerLockPath(box), JSON.stringify({
    pid, hostname: hostname(), startedAt: new Date().toISOString(), token: 'dead', reads: 5,
  }));
  await disableRemoteModule(box.env);
  expect(readRemoteRunnerRecord(box)).toBeNull();
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
  expect(existsSync(box.setting + '.stop')).toBe(false);
});

it.each(['live lock', 'live record', 'new authority', 'new share', 'lost reply'])('rechecks after socket shutdown (%s)', async state => {
  const box = pairedBox();
  await box.enable();
  const record = { runnerId: 'worker', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const slot = acquireRunnerLock(box);
  if (!slot.ok) throw new Error(slot.reason);
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle() {
    if (state !== 'live lock') slot.handle.release();
    if (state !== 'live record') clearRemoteRunnerRecord(box);
    if (state === 'new authority' || state === 'lost reply') writeFileSync(resolveRunnerAuthorityPath(box), 'late authority');
    if (state === 'new share') expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('new'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    if (state === 'lost reply') return { ok: false, op: 'stop', reason: 'socket-error' };
    return { ok: true, op: 'stop', running: false, ...record };
  } });
  if (!control.ok) throw new Error(control.reason);
  try {
    expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    if (state.startsWith('live')) {
      await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
      expect(existsSync(box.setting + '.stop')).toBe(true);
    } else {
      await disableRemoteModule(box.env);
      expect(existsSync(resolveRunnerAuthorityPath(box))).toBe(false);
      expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
    }
  } finally { control.server.close(); slot.handle.release(); clearRemoteRunnerRecord(box); }
  await disableRemoteModule(box.env);
});

it.each(['authority', 'clock', 'runtime rotation'])('keeps the address on failed %s retirement and retries', async fault => {
  const box = pairedBox();
  await box.enable();
  const disk = resolveRunnerAuthorityPath(box);
  const authority = fault === 'runtime rotation' ? resolveRunnerAuthorityPath(box, 'write') : disk;
  const clock = resolveQualifiedClockPath(box.root);
  for (const file of [authority, clock]) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, 'grant', { mode: 0o600 });
  }
  const blocked = fault === 'clock' ? clock : authority;
  const { rmSync: removeFile, renameSync: renameFile } = fs;
  const remove = vi.spyOn(fs, 'rmSync').mockImplementation((path, args) => {
    if (path === blocked) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    removeFile(path, args);
  });
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === disk) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    renameFile(from, to);
  });
  try {
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
    expect(existsSync(box.setting + '.stop')).toBe(true);
    expect(existsSync(blocked)).toBe(true);
    expect(existsSync(fault === 'clock' ? authority : clock)).toBe(false);
    await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  } finally { remove.mockRestore(); rename.mockRestore(); }
  await disableRemoteModule(box.env);
  expect(existsSync(blocked)).toBe(false);
  expect(existsSync(box.setting + '.stop')).toBe(false);
});

it('requires a fresh down stamp before confirming disable on an already stopped address', async () => {
  const box = pairedBox();
  await box.enable();
  disableRemoteControlServing(box.root, Date.now(), 'down');
  const initial = stopStamp(box.root);
  const write = durable.replaceDurably;
  const full = vi.spyOn(durable, 'replaceDurably').mockImplementation((...args) => {
    if (args[1] === resolveShareServingStatePath(box.root)) throw new Error('ENOSPC');
    write(...args);
  });
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  full.mockRestore();
  await disableRemoteModule(box.env);
  expect(stopStamp(box.root)).not.toBe(initial);
});

it('retains the only custom address when recovery cannot be written', async () => {
  const box = pairedBox();
  await box.enable();
  const setting = readRemoteSetting(box.env);
  enableRemoteControlServing(box.root);
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('test'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  for (const suffix of ['.stop', '.stop.bak']) rmSync(box.setting + suffix);
  const write = durable.replaceDurably;
  const full = vi.spyOn(durable, 'replaceDurably').mockImplementation((...args) => {
    if (args[1].startsWith(box.setting + '.stop')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    write(...args);
  });
  const owned = vi.fn(async () => {});
  await expect(disableRemoteModule(box.env, owned)).rejects.toThrow('remote-stop-unconfirmed');
  expect(owned).toHaveBeenCalledOnce();
  expect(readRemoteSetting(box.env)).toEqual(setting);
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
  expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  full.mockRestore();
  await disableRemoteModule(box.env);
  expect(readRemoteSetting(box.env)).toBeNull();
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
});

it('a dead lock does not conceal a different live record', async () => {
  const box = pairedBox();
  await box.enable();
  expect(writeRemoteRunnerRecord(box, { runnerId: 'live', socketPath: '/unused', pid: process.pid })).toBe(true);
  writeFileSync(resolveRunnerLockPath(box), JSON.stringify({
    pid: 2147483647, hostname: hostname(), startedAt: new Date().toISOString(), token: 'dead', reads: 5,
  }));
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  clearRemoteRunnerRecord(box);
  await disableRemoteModule(box.env);
});

it('never writes an unlocked latch if both the lock and cancellation fail', async () => {
  const box = pairedBox();
  await box.enable();
  enableRemoteControlServing(box.root);
  const settings = await import('../../src/workstation/local/remote-setting.js');
  const cancel = vi.spyOn(settings, 'cancelAutomaticStart').mockImplementation(() => { throw new Error('fault'); });
  const fail = vi.spyOn(mutation, 'resolveMutationFlock').mockReturnValue('/usr/bin/false');
  await expect(disableRemoteModule(box.env)).rejects.toThrow('remote-stop-unconfirmed');
  expect(fail).toHaveBeenCalled();
  expect(readRemoteControlServingState(box.root).serving).toBe(true);
  cancel.mockRestore();
  fail.mockRestore();
  await disableRemoteModule(box.env);
});

it('stops a worker that arrived while the owned worker was stopping', async () => {
  const box = pairedBox();
  await box.enable();
  const record = { runnerId: 'later', socketPath: remoteRunnerSocketPath(box), pid: process.pid };
  const handle = vi.fn(() => {
    clearRemoteRunnerRecord(box);
    return { ok: true as const, op: 'stop', running: false, ...record };
  });
  const control = await startRemoteRunnerControlServer({ ...box, ...record, handle });
  if (!control.ok) throw new Error(control.reason);
  try {
    await disableRemoteModule(box.env, async () => {
      expect(writeRemoteRunnerRecord(box, record)).toBe(true);
      enableRemoteControlServing(box.root);
      expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    });
    expect(handle).toHaveBeenCalledOnce();
    expect(readRemoteControlServingState(box.root).serving).toBe(false);
    expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
  } finally { control.server.close(); }
});
