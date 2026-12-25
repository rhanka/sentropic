import { expect, it, onTestFinished, vi } from 'vitest';
import { productionUpWiring } from '../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { startRemoteRunnerWorker } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { readRemoteControlKillFlag, runRemoteControlVerb, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { disableRemoteControlServing, readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { day, hour, pairingSite } from './fixtures/pairing-site.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { epoch } from './fixtures/rolling-link.js';

it('keeps a local kill made while the site is answering the renewal challenge', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.transport.mockImplementationOnce(async request => {
    const reply = await link.handle(request);
    setRemoteControlKillFlag(link.box.root);
    return reply;
  });
  link.advance(12 * hour, false);
  socket.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  expect(link.requests).toHaveLength(3);
  await link.tick(2 * day);
  expect(link.posts()).toHaveLength(1);
  expect(link.sockets).toHaveLength(1);
  expect(link.client.getState()).toBe('killed');
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
  expect(readRunnerAuthority(link.store).state).toBe('invalid');
});

it.each(['kill', 'off', 'down'])('keeps %s during the reconnect delay after a successful renewal', async stop => {
  const link = await pairingSite({ legacy: true });
  const first = link.admit(day);
  link.advance(12 * hour, false);
  first.receive('ping', { at: epoch + 12 * hour });
  first.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(first.close).toHaveBeenCalledOnce();
  if (stop === 'kill') setRemoteControlKillFlag(link.box.root);
  if (stop === 'off') disableRemoteControlServing(link.box.root);
  if (stop === 'down') link.client.stop();
  await link.tick(47_000);
  await link.tick(2 * day);
  expect(link.sockets).toHaveLength(1);
  expect(link.requests).toHaveLength(4);
  expect(link.client.getAuthority()).toBeNull();
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(stop === 'kill');
  expect(readRemoteControlServingState(link.box.root).serving).toBe(stop !== 'off');
});

it.each([false, true])('honours a kill after redial but before the next proof (legacy=%s)', async legacy => {
  const link = await pairingSite({ legacy });
  link.admit(day).peer.onClose('ws-close-1000');
  await link.tick(1000);
  const next = link.sockets[1];
  setRemoteControlKillFlag(link.box.root);
  next.hello(legacy ? { linkQuery: undefined } : {});
  expect(next.sent.map(frame => frame.t)).toEqual([]);
  expect(next.close).toHaveBeenCalledOnce();
  expect(link.client.getState()).toBe('killed');
  await link.tick(2 * day);
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
  expect(link.sockets).toHaveLength(2);
  expect(link.posts()).toHaveLength(1);
});

it.each(['kill', 'off'])('never publishes successor authority across a local %s during sync', async stop => {
  const link = await pairingSite();
  const ended = vi.fn();
  link.client.watchWorkerLifetime(vi.fn(), ended);
  link.sockets[0].receive('err', { code: 'broker-superseded', retryable: false });
  await link.tick(1000);
  const next = link.sockets[1];
  next.admit(false, day);
  if (stop === 'kill') setRemoteControlKillFlag(link.box.root);
  else disableRemoteControlServing(link.box.root);
  next.receive('state.active', { syncGeneration: 1, stateRevision: 1, imageSha256: next.sent.at(-1)?.imageSha256 });
  await Promise.resolve();
  expect(link.client.getAuthority()).toBeNull();
  expect(readRunnerAuthority(link.store).state).toBe('invalid');
  expect(ended).toHaveBeenCalledExactlyOnceWith(stop === 'kill' ? 'killed' : 'disabled');
  await link.tick(2 * day);
  expect(link.sockets).toHaveLength(2);
  expect(link.requests).toHaveLength(2);
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(stop === 'kill');
  expect(readRemoteControlServingState(link.box.root).serving).toBe(stop !== 'off');
});

it('checks the kill again when the clock sample returns after activation', async () => {
  const link = await pairingSite();
  link.admit(day).peer.onClose('ws-close-1000');
  await link.tick(1000);
  link.sockets[1].admit(true, day);
  setRemoteControlKillFlag(link.box.root);
  await Promise.resolve();
  expect(readRunnerAuthority(link.store).state).toBe('invalid');
  expect(link.client.getAuthority()).toBeNull();
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
});

it('keeps the right to clear the kill with a typed, interactive up', async () => {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  onTestFinished(() => { vi.unstubAllEnvs(); box.dispose(); });
  setRemoteControlKillFlag(box.root);
  disableRemoteControlServing(box.root);
  const open = vi.fn(() => ({ send() {}, close() {} }));
  let pending: ReturnType<typeof startRemoteRunnerWorker> | undefined;
  const startRunner = () => {
    pending = startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
    return { ok: true };
  };
  const up = (isInteractive: boolean, confirm: string) =>
    runRemoteControlVerb('up', { ...box, isInteractive, confirm, startRunner });
  expect(up(false, 'up')).toMatchObject({ ok: false, reason: 'terminal-gate' });
  expect(up(true, '')).toMatchObject({ ok: false, reason: 'terminal-gate' });
  expect(pending).toBeUndefined();
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(up(true, 'up').ok).toBe(true);
  const worker = await pending;
  if (!worker?.ok) throw new Error(worker?.reason ?? 'worker did not start');
  try {
    expect(open).toHaveBeenCalledOnce();
    expect(readRemoteControlKillFlag(box.root).kill).toBe(false);
    expect(readRemoteControlServingState(box.root).serving).toBe(true);
  } finally {
    worker.cleanup();
  }
});
