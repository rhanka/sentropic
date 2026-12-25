import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  publishRunnerAuthority, readRunnerAuthority,
} from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { querySite } from './fixtures/query-site.js';
import { epoch, identity } from './fixtures/rolling-link.js';

function pendingLink() {
  const link = querySite();
  const ended = vi.fn();
  link.client.watchWorkerLifetime(vi.fn(), ended);
  // An unbound handshake has no claim on an existing runner's record.
  const prior = publishRunnerAuthority({
    ...link.store, ...identity, serverNowMs: epoch, authorityExpiresAtMs: epoch + 5800,
  });
  expect(prior.state).toBe('valid');
  return { ...link, ended, prior };
}

describe.each(['broker-generation-unconfirmed', 'broker-fence-pending', 'recovery-required', 'broker-superseded'])('%s', code => {
  it.each(['before hello', 'during query', 'after auth'])('retries despite retryable=false %s', phase => {
    const { client, sockets, advance, store, prior, ended } = pendingLink();
    const first = sockets[0];
    if (phase !== 'before hello') first.hello();
    if (phase === 'after auth') first.answer('clear');
    first.receive('err', { code, retryable: false });
    expect(client.getState()).toBe('disconnected');
    expect(client.readLinkStatus()).toMatchObject({ state: 'disconnected', reason: code });
    expect(readRunnerAuthority(store)).toEqual(prior);
    expect(first.close).toHaveBeenCalledOnce();
    advance(999);
    expect(sockets).toHaveLength(1);
    expect(client.getAuthority()).toBeNull();
    advance(1);
    sockets[1].admit();
    expect(client.getState()).toBe('ready');
    expect(client.getAuthority()).not.toBeNull();
    expect(client.readLinkStatus()?.reason).toBeUndefined();
    expect(ended).not.toHaveBeenCalled();
    client.stop();
  });

  it.each([false, true])('fences the bound link and reconnects (active=%s)', async active => {
    const { client, sockets, advance, store } = querySite();
    sockets[0].admit(active);
    await Promise.resolve();
    if (active) expect(readRunnerAuthority(store).state).toBe('valid');
    sockets[0].receive('err', { code, retryable: false });
    expect(client.readLinkStatus()).toMatchObject({ state: 'disconnected', reason: code });
    expect(client.getAuthority()).toBeNull();
    expect(readRunnerAuthority(store).state).toBe('invalid');
    advance(0);
    sockets[1].admit();
    expect(client.getState()).toBe('ready');
    client.stop();
  });
});

it.each([false, true])('waits for fresh authority from the successor after takeover (legacy=%s)', async legacy => {
  const { client, sockets, advance, store, contract } = querySite({ legacy });
  const ended = vi.fn();
  client.watchWorkerLifetime(vi.fn(), ended);
  const first = sockets[0];
  first.hello(legacy ? { linkQuery: undefined } : {});
  if (!legacy) first.answer('clear');
  first.receive('err', { code: 'broker-superseded', retryable: false });
  advance(1000);
  const successor = sockets[1];
  expect(successor).toBeDefined();
  successor.hello(legacy ? { linkQuery: undefined } : {});
  if (!legacy) successor.answer('clear');
  const auth = successor.sent.at(-1);
  expect(auth?.t).toBe('auth');
  expect(auth?.signature).not.toBe(first.sent.at(-1)?.signature);
  const fresh = { brokerGeneration: '5', bootId: 'next', trunkId: 'new' };
  const ready = { ...fresh, stateGeneration: '8', linkGeneration: 2, syncGeneration: 1, stateSync: 'full',
    bindNonce: 'a'.repeat(22), serverTime: new Date(store.now()).toISOString(),
    hardExpiresAt: new Date(epoch + 120_000).toISOString(), authorityExpiresAtMs: store.now() + 5800 };
  first.receive('ready', { ...ready, ...identity });
  expect(client.getAuthority()).toBeNull();
  successor.receive('ready', ready);
  const sync = { syncGeneration: 1, stateRevision: 2 };
  const begin = successor.receive('state.begin', { ...sync, partCount: 0, grantCount: 0, revocationCount: 0 });
  const imageSha256 = createHash('sha256').update(contract.canonicalStateRecordBytes(begin)).digest('hex');
  successor.receive('state.end', { ...sync, partCount: 0, imageSha256 });
  expect(client.getAuthority()).toBeNull();
  expect(readRunnerAuthority(store).state).toBe('invalid');
  successor.receive('state.active', { ...sync, imageSha256 });
  await Promise.resolve();
  expect(client.getAuthority()?.stateRevision).toBe(2);
  expect(readRunnerAuthority(store)).toMatchObject({ state: 'valid', record: fresh });
  expect(ended).not.toHaveBeenCalled();
  client.stop();
});

it('backs off through an hour of refusals on a site without link.query', () => {
  const { client, sockets, advance, store } = querySite();
  const code = 'broker-generation-unconfirmed';
  // The fixture fixes jitter at its midpoint. The last retry falls at 3,601 s.
  for (const seconds of [1, 2, 4, 8, 16, ...Array(119).fill(30)]) {
    const count = sockets.length;
    const peer = sockets[count - 1];
    peer.hello({ linkQuery: undefined });
    expect(peer.sent.map(r => r.t)).toEqual(['auth']);
    peer.receive('err', { code, retryable: false });
    advance(seconds * 1000 - 1);
    expect(sockets).toHaveLength(count);
    expect(client.getAuthority()).toBeNull();
    advance(1);
    expect(sockets).toHaveLength(count + 1);
  }
  expect(store.now() - epoch).toBe(3_601_000);
  expect(sockets).toHaveLength(125);
  client.stop();
});

it.each([
  'public-key-revoked', 'unknown-enrolment', 'enrolment-revoked', 'record-expired',
  'enrolment-refresh-expired', 'hard-expired', 'v1-timebox-expired', 'killed',
  'invalid-signature', 'identity-mismatch', 'broker-generation-unknown',
])('stops and fences durable authority on a final %s refusal', code => {
  const { client, sockets, advance, store, ended } = pendingLink();
  sockets[0].hello({ linkQuery: undefined });
  sockets[0].receive('err', { code, retryable: false });
  expect(client.readLinkStatus()).toMatchObject({ state: 'auth-refused', reason: code });
  expect(ended).toHaveBeenCalledExactlyOnceWith('auth-refused');
  expect(readRunnerAuthority(store).state).toBe('invalid');
  advance(3_600_000);
  expect(sockets).toHaveLength(1);
});
