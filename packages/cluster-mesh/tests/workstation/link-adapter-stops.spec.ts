import { readFileSync, writeFileSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkstationLink, readLinkStatusFile } from '../../src/workstation/link/node-adapter.js';
import { setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import {
  disableRemoteControlServing, readRemoteControlServingState, resolveShareServingStatePath,
} from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

function adapter(persist = true) {
  const box = createRemoteAgentSandbox();
  onTestFinished(box.dispose);
  const close = vi.fn();
  const connect = vi.fn(async () => ({ close, send: vi.fn() }));
  const link = createWorkstationLink({
    nodeId: box.nodeId, statusRootDir: persist ? box.root : undefined, connector: { connect },
    attachment: { meshId: 'mesh', tenantId: 'tenant', enrolmentRef: 'ref' },
  });
  return { link, connect, close, root: box.root };
}

it.each([false, true])('does not reset a stop with another dial (persist=%s)', async persist => {
  const { link, connect, root } = adapter(persist);
  await link.connect();
  link.stop('down');
  const stopped = { state: 'stopped', phase: 'TERMINATED', generation: 1, reason: 'down' };
  await link.reconnect();
  await link.connect();
  expect(link.status()).toMatchObject(stopped);
  expect(connect).toHaveBeenCalledOnce();
  if (persist) expect(readLinkStatusFile(root)).toMatchObject(stopped);
});

it.each(['kill', 'revoked', 'superseded', 'bye'])('does not redial after a current %s', async t => {
  const { link, connect } = adapter(false);
  await link.connect();
  const reason = t === 'revoked' ? { reason: t } : {};
  expect(link.dispatchInbound({ v: 1, t, ch: 0, s: 0, ...reason })).toMatchObject({ terminated: true, code: t });
  await link.reconnect();
  expect(link.owner.termination()?.code).toBe(t);
  expect(connect).toHaveBeenCalledOnce();
});

it('preserves the explicit stop cause even with a custom termination code', async () => {
  const { link, connect } = adapter();
  await link.connect();
  link.terminate('local-denial', 'kill');
  await link.reconnect();
  expect(link.status()).toMatchObject({ phase: 'TERMINATED', reason: 'local-denial' });
  expect(connect).toHaveBeenCalledOnce();
});

it('checks the owner before replacing a generation it already revoked', async () => {
  const { link, connect } = adapter(false);
  const { transport } = await link.connect();
  link.owner.dispatchInbound(transport, { v: 1, t: 'revoked', ch: 0, s: 0, reason: 'revoked' });
  expect((await link.reconnect()).phase).toBe('TERMINATED');
  expect(connect).toHaveBeenCalledOnce();
});

it('allows another attempt after an ordinary transport failure', async () => {
  const { link, connect } = adapter();
  await link.connect();
  link.terminate('network-cut', 'transport-closed');
  expect(await link.reconnect()).toMatchObject({ generation: 2, phase: 'HANDSHAKING' });
  expect(connect).toHaveBeenCalledTimes(2);
  link.stop();
});

it.each(['first dial', 'reconnect'])('keeps a durable kill and refuses the %s', async phase => {
  const { link, root, connect } = adapter();
  if (phase === 'reconnect') await link.connect();
  const path = setRemoteControlKillFlag(root);
  const original = readFileSync(path, 'utf8');
  if (phase === 'reconnect') await link.reconnect();
  else await link.connect();
  expect(connect).toHaveBeenCalledTimes(phase === 'reconnect' ? 1 : 0);
  expect(readFileSync(path, 'utf8')).toBe(original);
  expect(readLinkStatusFile(root)).toMatchObject({ state: 'stopped', generation: 1, reason: 'killed' });
});

it.each(['down', 'kill', 'off'])('closes a pending reconnect if %s wins the race', async stop => {
  const { link, root, connect, close } = adapter();
  await link.connect();
  const pending = link.reconnect();
  if (stop === 'down') link.stop('down');
  if (stop === 'kill') setRemoteControlKillFlag(root);
  if (stop === 'off') disableRemoteControlServing(root);
  expect((await pending).phase).toBe('TERMINATED');
  expect(close).toHaveBeenCalledTimes(2);
  await link.reconnect();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(readLinkStatusFile(root)?.state).toBe('stopped');
  if (stop === 'off') expect(readRemoteControlServingState(root).serving).toBe(false);
});

it.each(['kill', 'off'])('keeps a damaged %s marker closed', async stop => {
  const { link, root, connect } = adapter();
  await link.connect();
  const path = stop === 'kill' ? setRemoteControlKillFlag(root) : resolveShareServingStatePath(root);
  writeFileSync(path, '{');
  await link.reconnect();
  expect(connect).toHaveBeenCalledOnce();
  expect(readFileSync(path, 'utf8')).toBe('{');
  expect(link.status().state).toBe('stopped');
});
