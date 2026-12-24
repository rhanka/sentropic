import { verify } from 'node:crypto';
import { expect, it } from 'vitest';
import { createStaticTrunkContractProvider } from '../../src/workstation/link/trunk-contract.js';
import { generateNodeKey, loadNodeKey } from '../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { disableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { querySite } from './fixtures/query-site.js';
import { epoch, identity } from './fixtures/rolling-link.js';
import { FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';

it('signs a separate question and a fresh ordinary proof only after clear on that socket', () => {
  const { sockets: [socket], client, advance, box, contract } = querySite();
  const key = loadNodeKey(box);
  if (key.state !== 'present') throw new Error(key.state);
  const { nonce, sent } = socket;
  socket.hello();
  const proof = { nodeId: box.nodeId, enrolmentRef: FAKE_ENROLMENT.enrolmentRef, protocolVersions: [1, 2] };
  const query = { ...proof, clientTime: epoch };
  expect(sent).toEqual([{ v: 1, ch: 0, s: 1, t: 'link.query', ...query, signature: expect.any(String) }]);
  expect(client.getAuthority()).toBeNull();
  advance(1234);
  socket.answer('clear');
  const auth = { ...proof, clientTime: epoch + 1234 };
  expect(sent[1]).toEqual({ v: 1, ch: 0, s: 2, t: 'auth', ...auth, signature: expect.any(String) });
  const challenge = { ...FAKE_ENROLMENT, serverTime: epoch, nonce };
  const queryFields = { ...challenge, ...query, t: 'link.query' };
  const authFields = { ...challenge, ...auth };
  function valid(index: number, fields: object) {
    const signature = Buffer.from(String(sent[index].signature), 'base64');
    expect(signature.length).toBe(64);
    expect(signature.toString('base64')).toBe(sent[index].signature);
    const bytes = Buffer.from(JSON.stringify(fields, Object.keys(fields).sort()));
    return verify(null, bytes, key.publicKeyPem, signature);
  }
  expect(valid(0, queryFields)).toBe(true);
  expect(valid(1, authFields)).toBe(true);
  expect(valid(0, { ...challenge, ...query })).toBe(false);
  expect(valid(1, { ...authFields, t: 'link.query' })).toBe(false);
  for (const field of Object.keys(queryFields)) {
    expect(valid(0, { ...queryFields, [field]: 'changed' })).toBe(false);
    expect(valid(1, { ...authFields, [field]: 'changed' })).toBe(false);
  }
  for (const codec of [contract, createStaticTrunkContractProvider()]) {
    const accepts = (r: object) => codec.decodeFrame(contract.encodeFrame({ ...r })).ok;
    expect(accepts(sent[0])).toBe(true);
    expect(accepts({ ...sent[0], nonce })).toBe(false);
    expect(accepts({ ...sent[0], signature: 'bad' })).toBe(false);
    const state = { v: 1, s: 2, ch: 0, t: 'link.state', state: 'clear', nonce };
    expect(accepts(state)).toBe(true);
    expect(accepts({ ...state, extra: true })).toBe(false);
  }
  // The earlier hello still consumes the elapsed time even if ready repeats its stamp.
  socket.receive('ready', { ...identity, linkGeneration: 1, syncGeneration: 1, stateSync: 'full',
    bindNonce: 'a'.repeat(22), serverTime: new Date(epoch).toISOString(),
    hardExpiresAt: new Date(epoch + 7500).toISOString(), authorityExpiresAtMs: epoch + 5800 });
  expect(client.getHardExpiryRemainingMs()).toBe(7500 - 1234);
});

it.each([{ nonce: 'bad' }, { nonce: 'n'.repeat(43) }, { protocolVersions: [1] }, { serverTime: 1.2 }])(
  'refuses to sign a malformed query challenge %j', fields => {
    const { sockets: [socket] } = querySite();
    socket.hello(fields);
    expect(socket.sent).toEqual([]);
    expect(socket.close).toHaveBeenCalledOnce();
  });

it.each(['nonce', 'extra', 'state', 'channel', 'sequence', 'extension', 'duplicate', 'timeout', 'suspend'])(
  'never authenticates on a bad answer or a late callback (%s)', fault => {
    const { sockets, advance, client } = querySite();
    const first = sockets[0];
    first.hello();
    if (fault === 'duplicate') {
      const body = Buffer.from('{"ch":0,"nonce":"' + first.nonce + '","s":2,"state":"occupied","state":"clear","t":"link.state","v":1}');
      const size = Buffer.alloc(4);
      size.writeUInt32BE(body.length);
      first.peer.onMessage(Buffer.concat([size, body]));
    } else if (fault === 'extension') first.receive('x-test');
    else if (fault === 'timeout') advance(2000);
    else {
      if (fault === 'suspend') advance(2000, false);
      first.answer(fault === 'state' ? 'unknown' : 'clear',
        { nonce: { nonce: 'A'.repeat(43) }, channel: { ch: 1 }, sequence: { s: 3 }, extra: { age: 0 } }[fault]);
    }
    expect(first.close).toHaveBeenCalledOnce();
    advance(1000);
    sockets[1].hello();
    first.answer('clear', { s: 2 });
    first.peer.onClose('ws-close-1000');
    expect(sockets.map(s => s.sent.map(r => r.t))).toEqual([['link.query'], ['link.query']]);
    expect(client.getAuthority()).toBeNull();
  });

it.each(['kill', 'serving', 'disabled', 'clock', 'identity', 'stop'])('rechecks %s before signing auth on clear', mode => {
  const { sockets: [socket], client, box, store, keyOptions } = querySite();
  socket.hello();
  if (mode === 'kill') setRemoteControlKillFlag(box.root);
  if (mode === 'serving') disableRemoteControlServing(box.root);
  if (mode === 'disabled') box.env.H2A_REMOTE_CONTROL = '0';
  if (mode === 'clock') store.readBootMs = () => NaN;
  if (mode === 'identity') {
    keyOptions.configDir = box.root;
    const replacement = generateNodeKey(keyOptions);
    if (replacement.state !== 'present') throw new Error(replacement.state);
    expect(replacement.nodeId).not.toBe(box.nodeId);
  }
  if (mode === 'stop') client.stop();
  socket.answer('clear');
  expect(socket.sent.map(r => r.t)).toEqual(['link.query']);
  expect(socket.close).toHaveBeenCalledOnce();
  expect(client.getAuthority()).toBeNull();
  if (mode === 'identity') expect(client.getState()).toBe('auth-refused');
});

it('does not extend the first hard ceiling while waiting for a clear', () => {
  const { sockets, client, advance } = querySite();
  sockets[0].admit(true, 7500);
  advance(5800);
  expect(client.getAuthority()).toBeNull();
  advance(50);
  advance(0);
  sockets[1].hello();
  advance(1650, false);
  sockets[1].answer('clear');
  expect(sockets[1].sent.map(r => r.t)).toEqual(['link.query']);
  expect(client.getState()).toBe('hard-expired');
  advance(60_000);
  expect(sockets).toHaveLength(2);
});

it.each(['identity-mismatch', 'killed', 'revoked', 'broker-superseded', 'hard-expired'])(
  'stops on a definitive %s refusal without falling back to direct authentication', code => {
    const { sockets, client, advance } = querySite();
    sockets[0].hello();
    sockets[0].receive('err', { code, retryable: false });
    advance(60_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent.map(r => r.t)).toEqual(['link.query']);
    expect(client.getAuthority()).toBeNull();
    expect(client.readLinkStatus()?.reason).toBe(code);
  });
