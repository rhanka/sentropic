import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { deleteNodeKey, generateNodeKey } from '../../src/workstation/enrolment-client/node-key.js';
import { renewalAdvice } from '../../src/workstation/enrolment-client/renewal-http.js';
import { REMOTE_CONTROL_ENV } from '../../src/workstation/consent/env.js';
import { readRemoteControlKillFlag, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { disableRemoteControlServing, readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { mintProof, SESSION } from '../remote/enrolment-testkit.js';
import { day, hour, pairingSite, settle } from './fixtures/pairing-site.js';
import { epoch } from './fixtures/rolling-link.js';

it.each([
  [{ offline: 14 * day }, 'enrolment-refresh-expired', 'window'],
  [{ offline: 90 * day }, 'enrolment-hard-expired', 'expired'],
] as const)('closes the first dial on confirmed expiry, explains the stop after cleanup and never loops (%s)', async (opts, reason, advice) => {
  const link = await pairingSite(opts);
  expect(link.sockets).toHaveLength(1);
  expect(link.sockets[0].close).toHaveBeenCalledOnce();
  expect(link.client.readLinkStatus()?.reason).toBe(reason);
  expect(link.posts()).toHaveLength(1);
  await link.tick(91 * day);
  expect(link.requests).toHaveLength(2);
  link.client.beginStop();
  link.client.stop(link.client.getState());
  expect(remoteControlStatusLine(readRemoteControlStatus(link.box))).toContain(advice);
  if (reason === 'enrolment-hard-expired') {
    const status = 'link=stopped:' + reason;
    expect(remoteControlStatusLine(readRemoteControlStatus(link.box))).toContain(status);
    expect(readFileSync(new URL('../../README.md', import.meta.url), 'utf8')).toContain(status);
  }
});

it.each(['active', 'unknown', 'unreachable'])(
  'shows a refusal until renewal succeeds when the status probe is %s', async probe => {
    const link = await pairingSite();
    const ended = vi.fn();
    link.client.watchWorkerLifetime(vi.fn(), ended);
    const socket = link.admit(2 * day);
    const line = () => remoteControlStatusLine(readRemoteControlStatus(link.box));
    const advice = renewalAdvice['refresh-refused'];
    const unavailable = () => link.transport.mockImplementationOnce(link.handle).mockResolvedValueOnce(
      Response.json({ code: 'refresh-unavailable', retryable: true, retryAfterSec: 5 }, { status: 503 }));
    link.advance(12 * hour, false);
    socket.receive('pong', { at: link.store.now() });
    unavailable();
    await link.tick();
    expect(line()).toContain('link=ready');
    expect(readRemoteControlStatus(link.box).linkAdvice).toBeNull();

    link.transport.mockImplementationOnce(link.handle)
      .mockResolvedValueOnce(Response.json({ code: 'refresh-refused' }, { status: 403 }));
    if (probe === 'unknown') link.transport.mockResolvedValueOnce(
      Response.json({ status: 'unknown', serverTime: link.site.clock.nowIso() }));
    if (probe === 'unreachable') link.transport.mockRejectedValueOnce(new Error('offline'));
    await link.tick(5000);
    expect(link.requests.at(-1)?.url).toMatch(/\/status$/);
    expect(line()).toContain(advice);
    expect(line()).not.toContain('link=ready');
    link.advance(59_999, false);
    socket.receive('pong', { at: link.store.now() });
    await link.tick();
    expect(link.posts()).toHaveLength(3);
    unavailable();
    await link.tick(1);
    expect(link.posts()).toHaveLength(4);
    expect(line()).toContain(advice);
    await link.tick(8000);
    expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
    expect(line()).not.toContain(advice);
    expect(line()).toContain('link=ready');
    expect(ended).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    link.client.stop();
  });

async function refusedRenewal(runningVersion?: string) {
  const link = await pairingSite({ runningVersion });
  const socket = link.admit(2 * day);
  link.advance(12 * hour, false);
  socket.receive('pong', { at: link.store.now() });
  link.transport.mockImplementationOnce(link.handle)
    .mockResolvedValueOnce(Response.json({ code: 'refresh-refused' }, { status: 403 }));
  await link.tick();
  expect(link.requests.at(-1)?.url).toMatch(/\/status$/);
  return link;
}

it('clears a refusal on the first accepted renewal after a client restart, before admission', async () => {
  const link = await refusedRenewal();
  link.client.beginStop(); // Interrupt the worker before stop() writes local-stop.
  const restarted = link.start();
  expect(restarted.readLinkStatus()?.reason).toBe('refresh-refused');
  await link.tick();
  expect(link.posts()).toHaveLength(3);
  expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
  expect(restarted.readLinkStatus()).not.toHaveProperty('reason');
  link.sockets[1].admit(true, 2 * day);
  expect(remoteControlStatusLine(readRemoteControlStatus(link.box))).toContain('link=ready');
  restarted.stop();
});

it('preserves another reason written before the refused renewal succeeds', async () => {
  const link = await refusedRenewal();
  expect(link.client.readLinkStatus()?.reason).toBe('refresh-refused');
  link.advance(60_000, false);
  link.sockets[0].receive('pong', { at: link.store.now() });
  writeLinkStatusFile(link.box.root, { reason: 'recovery-required', updatedAt: link.store.now() });
  await link.tick();
  expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
  expect(link.client.readLinkStatus()?.reason).toBe('recovery-required');
  link.client.stop();
});

it.each(['probe', 'notice'])('prioritizes verification from a %s over a renewal refusal', async source => {
  const link = await refusedRenewal(source === 'probe' ? 'different/1.0.0' : undefined);
  if (source === 'notice') link.sockets[0].receive('enrol.lifecycle', { kind: 'step-up-required' });
  const status = readRemoteControlStatus(link.box);
  expect(status.link?.reason).toBe('step-up-required');
  expect(status.linkAdvice).toBe(renewalAdvice['step-up-required']);
  link.client.stop();
});

it('honours a revocation made while disconnected and never opens another socket', async () => {
  const link = await pairingSite();
  link.admit(day).peer.onClose('ws-close-1000');
  await link.sharedStore.store.revokeEnrolmentRecord(link.binding.enrolmentRef, {
    revokedAt: link.site.clock.nowIso(), revokedBy: 'user', reason: 'revoked',
  });
  await link.tick(2 * day);
  await link.tick(30 * day);
  expect(link.client.readLinkStatus()).toMatchObject({ state: 'revoked', reason: 'enrolment-revoked' });
  expect(link.posts()).toHaveLength(2);
  expect(link.sockets).toHaveLength(1);
});

it.each(['local kill', 'off', 'disable', 'kill', 'revoked', 'down'])(
  'keeps %s effective even if the site committed before the reply arrived', async stop => {
    const link = await pairingSite();
    const socket = link.admit(day);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async request => {
      const reply = await link.handle(request);
      await pending;
      return reply;
    });
    link.advance(12 * hour, false);
    socket.receive('pong', { at: epoch + 12 * hour });
    await link.tick();
    expect(link.posts()).toHaveLength(2);
    expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
    if (stop === 'local kill') setRemoteControlKillFlag(link.box.root);
    else if (stop === 'off') disableRemoteControlServing(link.box.root);
    else if (stop === 'disable') link.box.env[REMOTE_CONTROL_ENV] = '0';
    else if (stop === 'down') link.client.stop();
    else socket.receive(stop, stop === 'kill' ? { killId: 'stop' } : { reason: 'revoked' });
    release();
    await settle();
    await link.tick(2 * day);
    expect(link.sockets).toHaveLength(1);
    expect(link.requests).toHaveLength(4);
    expect(link.client.getAuthority()).toBeNull();
    if (stop.includes('kill')) expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
    if (stop === 'off') expect(readRemoteControlServingState(link.box.root).serving).toBe(false);
  });

it('does not sign a challenge after a local stop or restart the link', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.transport.mockImplementationOnce(async request => {
    const response = await link.handle(request);
    link.client.beginStop();
    return response;
  });
  link.advance(12 * hour, false);
  socket.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  link.client.stop();
  await link.tick(day);
  expect(link.requests).toHaveLength(3);
  expect(link.posts()).toHaveLength(1);
  expect(link.sockets).toHaveLength(1);
});

it('keeps the earlier site cutoff and treats explicit hard expiry as final', async () => {
  const link = await pairingSite();
  const socket = link.admit(hour);
  expect(link.client.getHardExpiryRemainingMs()).toBe(hour);
  socket.receive('enrol.lifecycle', { kind: 'hard-expired' });
  await link.tick(50);
  await link.tick(day);
  expect(link.client.getState()).toBe('hard-expired');
  expect(link.posts()).toHaveLength(1);
  expect(link.sockets).toHaveLength(1);
});

it.each([
  ['err', { code: 'enrolment-revoked', retryable: false }, 'revoked'],
  ['err', { code: 'enrolment-refresh-expired', retryable: false }, 'auth-refused'],
] as const)('heeds a live site refusal %s %j before timers can refresh it', async (type, fields, state) => {
  const link = await pairingSite();
  const socket = link.admit(day);
  socket.receive(type, fields);
  await link.tick(2 * day);
  expect(link.client.getState()).toBe(state);
  expect(link.client.getAuthority()).toBeNull();
  expect(link.sockets).toHaveLength(1);
  expect(link.posts()).toHaveLength(1);
});

it('scans a wake batch for a queued kill before any renewal proof', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.advance(3 * day);
  await settle();
  socket.receive('kill', { killId: 'queued' });
  await link.tick(day);
  expect(link.requests).toHaveLength(2);
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
  expect(link.sockets).toHaveLength(1);
});

it.each(['killed', 'public-key-revoked'])('loses only the open connection on err %s', async code => {
  for (const active of [false, true]) {
    const link = await pairingSite();
    const ended = vi.fn();
    link.client.watchWorkerLifetime(vi.fn(), ended);
    const socket = link.sockets[0];
    socket.admit(active, day);
    socket.receive('err', { code, retryable: false });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(link.client.getState()).toBe('disconnected');
    expect(link.client.getAuthority()).toBeNull();
    expect(readRemoteControlKillFlag(link.box.root).kill).toBe(false);
    await link.tick();
    expect(link.sockets).toHaveLength(2);
    link.admit(day);
    expect(ended).not.toHaveBeenCalled();
    link.client.stop();
  }
});

it('obtains a new direct challenge after sleep during legacy authentication', async () => {
  const link = await pairingSite({ legacy: true });
  link.sockets[0].hello({ linkQuery: undefined });
  link.sockets[0].receive('err', { code: 'challenge-expired', retryable: false });
  await link.tick(1000);
  expect(link.sockets).toHaveLength(2);
  const next = link.admit(day);
  expect(next.sent[0].signature).not.toBe(link.sockets[0].sent[0].signature);
  link.client.stop();
});

it.each(['replaced', 'unreadable'])('never signs after the key becomes %s between challenge and proof', async change => {
  const onLinkTerminated = vi.fn();
  const link = await pairingSite({ terminalConsumer: { onOpen() {}, onLinkTerminated } });
  const socket = link.admit(day);
  const file = join(link.box.configDir, 'remote', 'keyring', link.node.keyId + '.json');
  const original = readFileSync(file);
  link.transport.mockImplementationOnce(async req => {
    const response = await link.handle(req);
    if (change === 'replaced') {
      deleteNodeKey(link.box);
      expect(generateNodeKey(link.box).state).toBe('present');
    } else writeFileSync(file, 'unreadable');
    return response;
  });
  link.advance(12 * hour, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.posts()).toHaveLength(1);
  if (change === 'replaced') {
    expect(link.client.getAuthority()).toBeNull();
    expect(link.client.readLinkStatus()?.reason).toBe('node-key-unavailable');
    expect(onLinkTerminated).toHaveBeenCalledWith(expect.objectContaining({ cause: 'auth-refused' }));
  } else {
    writeFileSync(file, original);
    await link.tick(2000);
    expect(link.posts()).toHaveLength(2);
    expect(link.sockets).toHaveLength(2);
  }
  link.client.stop();
});

it('keeps observation and lease refresh during step-up, then resumes operation after actual confirmation', async () => {
  const onRecord = vi.fn();
  const onConversationWatch = vi.fn();
  const link = await pairingSite({ runningVersion: 'different/1.0.0',
    terminalConsumer: { onOpen() {}, onRecord, onConversationWatch } });
  const ended = vi.fn();
  link.client.watchWorkerLifetime(vi.fn(), ended);
  const socket = link.admit(day);
  const identity = { sid: 'demo', generation: '1', incarnation: 'a' };
  const gate = link.client.getRunnerAuthority()!;
  expect(gate({ ...identity, operation: 'observe' }).allowed).toBe(true);
  expect(gate({ ...identity, operation: 'acquire' }).allowed).toBe(false);
  expect(link.client.readLinkStatus()?.reason).toBe('step-up-required');
  socket.receive('term.open', { ch: 2, sid: 'demo', mode: 'observe', afterSeq: null, receivedSegBytes: 0 });
  socket.receive('x-sx-watch', { ch: 2, sid: 'demo' });
  const acquire = { ...identity, ch: 2, action: 'acquire' };
  const beforeAcquire = socket.sent.length;
  socket.receive('term.ctl', acquire);
  expect(socket.sent.slice(beforeAcquire)).toMatchObject([
    { t: 'err', ch: 2, code: 'refused-step-up-required', retryable: false },
  ]);
  expect(onConversationWatch).toHaveBeenCalledOnce();
  expect(onRecord).not.toHaveBeenCalled();
  link.advance(59_999, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.requests).toHaveLength(2);
  await link.tick(1);
  expect(link.requests.at(-1)?.url).toMatch(/\/status$/);
  expect(link.posts()).toHaveLength(1);
  expect(gate({ ...identity, operation: 'term.in' }).allowed).toBe(false);
  link.advance(12 * hour - 60_000, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  const pending = (await link.lease())!;
  expect(pending.stepUpRequired).toBe(true);
  expect(pending.lastRefreshedAt).toBe(link.site.clock.nowIso());
  expect(link.posts()).toHaveLength(2);
  link.advance(1000, false);
  const { enrolmentRef, stepUpChallengeId } = pending;
  const proof = await mintProof(link.site, {
    purpose: 'anomaly-step-up', targetId: enrolmentRef + ':' + stepUpChallengeId,
  });
  expect(await link.site.authority.confirmAnomalyStepUp({
    enrolmentRef, session: SESSION, proof, heldAction: 'sessions.operate',
  })).toMatchObject({ ok: true });
  link.advance(59_000, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(gate({ ...identity, operation: 'acquire' }).allowed).toBe(true);
  socket.receive('term.ctl', acquire);
  expect(onRecord).toHaveBeenCalledOnce();
  expect(link.client.readLinkStatus()?.reason).toBeUndefined();
  expect(ended).not.toHaveBeenCalled();
  expect(socket.close).not.toHaveBeenCalled();
  link.client.stop();
});

it('fences operation on a lifecycle notice and survives a refused handshake during step-up', async () => {
  const releaseAllLeases = vi.fn(async () => undefined);
  const link = await pairingSite({ terminalConsumer: { onOpen() {}, releaseAllLeases } });
  const socket = link.admit(day);
  socket.receive('enrol.lifecycle', { kind: 'step-up-required' });
  expect(link.client.getState()).toBe('ready');
  expect(link.client.getRunnerAuthority()!({
    sid: 'demo', generation: '1', incarnation: 'a', operation: 'sx.permission',
  }).allowed).toBe(false);
  socket.peer.onClose('ws-close-1000');
  await link.tick();
  link.sockets[1].receive('err', { code: 'step-up-required', retryable: false });
  expect(releaseAllLeases).toHaveBeenCalledOnce();
  expect(link.client.getRunnerAuthority()!({
    sid: 'demo', generation: '1', incarnation: 'a', operation: 'acquire',
  }).allowed).toBe(false);
  await link.tick(59_999);
  expect(link.sockets).toHaveLength(2);
  await link.tick(1);
  expect(link.sockets).toHaveLength(3);
  link.admit(day);
  expect(link.client.readLinkStatus()?.reason).toBeUndefined();
  link.client.stop();
});
