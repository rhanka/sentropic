import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import * as uptime from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import * as boot from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { reachDetachedRunnerStop } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-verbs.js';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { enableRemoteControlServing, readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { guardTrunkPongWindow, publishTrunkPongAnchorBootMs, readTrunkPongAnchorBootMs } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { querySite } from './fixtures/query-site.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const last = 57 * 3_600_000;
const legacy = { linkQuery: undefined };

function resetRuntime(run: string) {
  rmSync(run, { recursive: true });
  mkdirSync(run, { mode: 0o700 });
}

function interrupted(mode: string) {
  const box = createRemoteAgentSandbox();
  onTestFinished(() => { vi.unstubAllEnvs(); box.dispose(); });
  if (mode === 'no XDG') delete box.env.XDG_RUNTIME_DIR;
  const run = box.env.XDG_RUNTIME_DIR;
  vi.stubEnv('XDG_RUNTIME_DIR', run);
  if (mode === '0.48') {
    const dir = join(box.root, 'remote-control');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'trunk-pong-anchor.json'), JSON.stringify({ lastPongSentBootMs: last }) + '\n', { mode: 0o600 });
  } else {
    expect(guardTrunkPongWindow(box.root)).toBe(true);
    publishTrunkPongAnchorBootMs(box.root, last);
  }
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(last);
  if (mode === 'lost runtime') resetRuntime(run!);
  return box;
}

it('authenticates immediately after a clean stop and reboot at 57 h', () => {
  const { box, client, sockets } = querySite({ bootAt: last, legacy: true });
  sockets[0].admit();
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(last);
  expect(client.stop().byeSent).toBe(true);
  resetRuntime(box.env.XDG_RUNTIME_DIR!);
  const next = querySite({ box, bootAt: 60_000 });
  expect(next.sockets).toHaveLength(1);
  next.sockets[0].hello(legacy);
  expect(next.sockets[0].sent).toMatchObject([{ t: 'auth' }]);
  next.client.stop();
});

it.each(['lost runtime', '0.48', 'no XDG', 'same boot', 'clock unavailable'])(
  'sends first legacy auth exactly when the 47 s window ends after interruption at 57 h (%s)', mode => {
    const bootAt = mode === 'same boot' ? last + 5000 : mode === 'clock unavailable' ? NaN : 60_000;
    const { client, advance, sockets, store } = querySite({ box: interrupted(mode), bootAt });
    let boot = 60_000;
    if (!Number.isFinite(bootAt)) {
      advance(1000);
      expect(sockets).toHaveLength(0);
      store.readBootMs = () => boot;
      advance(1000);
    }
    advance(0);
    expect(sockets).toHaveLength(1);
    sockets[0].hello(legacy);
    expect(sockets[0].sent).toEqual([]);
    const wait = mode === 'same boot' ? 42_000 : 47_000;
    boot += wait - 1;
    advance(wait - 1);
    expect(sockets).toHaveLength(1);
    boot++;
    advance(1);
    expect(sockets).toHaveLength(2);
    sockets[1].hello(legacy);
    expect(sockets[1].sent).toMatchObject([{ t: 'auth' }]);
    client.stop();
  },
);

it.each(['no XDG', '0.48'])('a clean down after ten minutes leaves up free to authenticate (%s)', mode => {
  const { client, advance, sockets, start } = querySite({ box: interrupted(mode), bootAt: 60_000 });
  advance(0);
  sockets[0].hello(legacy);
  advance(47_000);
  expect(sockets).toHaveLength(2);
  // A clean stop needs a live link. Unanswered auth retains its own window.
  sockets[1].admit(true, 700_000, true, 600_000);
  expect(client.getState()).toBe('ready');
  advance(553_000, false);
  expect(client.stop('down').byeSent).toBe(true);
  advance(40_000, false);
  const count = sockets.length;
  const next = start();
  sockets[count].hello(legacy);
  expect(sockets[count].sent).toMatchObject([{ t: 'auth' }]);
  next.stop();
});

function bootClock(now: number) {
  vi.spyOn(uptime, 'readBootMs').mockImplementation(options => options.readBootMs?.() ?? now);
  onTestFinished(() => { vi.restoreAllMocks(); });
}

it.each(['no XDG', '0.48', 'lost runtime', 'elapsed', 'other boot'])('idle down clears an obsolete trace (%s)', mode => {
  const id = vi.spyOn(boot, 'readBootId').mockReturnValue('old');
  const box = interrupted(mode);
  if (mode === 'lost runtime' || mode === 'other boot') id.mockReturnValue('new');
  bootClock(mode === 'elapsed' ? last + 47_000 : mode === 'other boot' ? last + 1 : 700_000);
  expect(runRemoteControlVerb('down', box).ok).toBe(true);
  expect(readTrunkPongAnchorBootMs(box.root)).toBeNull();
  const startRunner = () => {
    // Model the confirmed up's serving transition before starting the bare fake link.
    expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, reason: 'down' });
    enableRemoteControlServing(box.root);
    const { client, sockets } = querySite({ box, bootAt: 700_000 });
    expect(sockets).toHaveLength(1);
    sockets[0].hello(legacy);
    expect(sockets[0].sent).toMatchObject([{ t: 'auth' }]);
    client.stop();
    return { ok: true };
  };
  expect(runRemoteControlVerb('up', { ...box, isInteractive: true, confirm: 'up', startRunner }).ok).toBe(true);
});

it.each(['same boot', '0.48', 'no XDG', 'lost runtime'])('idle down preserves the remaining wait (%s)', async mode => {
  const box = interrupted(mode);
  bootClock(last + 5000);
  expect(runRemoteControlVerb('down', box).ok).toBe(true);
  await reachDetachedRunnerStop('down', box);
  const wait = mode === 'lost runtime' ? 47 : 42;
  const up = runRemoteControlVerb('up', { ...box, isInteractive: true, confirm: 'up', startRunner() {
    enableRemoteControlServing(box.root);
    return { ok: true };
  } });
  expect(up).toMatchObject({ notice: `Remote will wait up to ${wait} seconds for the previous connection to close.` });
  const { client, advance, sockets } = querySite({ box, bootAt: last + 5000 });
  advance(0);
  sockets[0].hello(legacy);
  expect(sockets[0].sent).toEqual([]);
  advance(wait * 1000 - 1);
  expect(sockets).toHaveLength(1);
  advance(1);
  sockets[1].hello(legacy);
  expect(sockets[1].sent).toMatchObject([{ t: 'auth' }]);
  client.stop();
});

it('detached down clears an abandoned guard only when no worker owns the slot', async () => {
  bootClock(60_000);
  const box = interrupted('no XDG');
  const lock = acquireRunnerLock(box);
  if (!lock.ok) throw new Error(lock.message);
  try {
    expect(runRemoteControlVerb('down', box).ok).toBe(false);
    await reachDetachedRunnerStop('down', box);
    expect(readTrunkPongAnchorBootMs(box.root)).toBe(last);
  } finally { lock.handle.release(); }
  expect(await reachDetachedRunnerStop('down', box)).toMatchObject({ via: 'none' });
  expect(readTrunkPongAnchorBootMs(box.root)).toBeNull();
});
