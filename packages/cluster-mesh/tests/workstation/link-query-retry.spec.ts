import { expect, it } from 'vitest';
import { readTrunkPongAnchorBootMs } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { querySite } from './fixtures/query-site.js';

it.each(['proxy close', 'silent', 'lost activation'])('asks until the origin lets go, even at 47 seconds (%s)', loss => {
  const { sockets, client, advance, box } = querySite();
  sockets[0].admit(loss !== 'lost activation');
  if (loss === 'proxy close') sockets[0].peer.onClose('ws-close-1000');
  else if (loss === 'silent') sockets[0].peer.onError(new Error('lost'));
  else {
    advance(3000); // The server may activate later and keep the link until second 48.
    sockets[0].peer.onClose();
  }
  advance(0);
  expect(client.getAuthority()).toBeNull();
  const anchor = readTrunkPongAnchorBootMs(box.root);
  for (let second = loss === 'lost activation' ? 3 : 0; second <= 47; ++second) {
    const current = sockets.at(-1)!;
    current.hello();
    current.answer('occupied');
    expect(current.sent.map(r => r.t)).toEqual(['link.query']);
    expect(current.close).toHaveBeenCalledOnce();
    expect(readTrunkPongAnchorBootMs(box.root)).toBe(anchor);
    const count = sockets.length;
    advance(999);
    expect(sockets).toHaveLength(count);
    advance(1);
    expect(sockets).toHaveLength(count + 1);
  }
  sockets.at(-1)!.admit();
  expect(client.getState()).toBe('ready');
  expect(sockets.flatMap(s => s.sent).filter(r => r.t === 'auth')).toHaveLength(2);
});

it('polls through D and switches to exponential backoff without a final blind auth', () => {
  const { sockets, advance } = querySite();
  sockets[0].hello();
  sockets[0].answer('occupied');
  advance(47_000);
  for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
    const current = sockets.at(-1)!;
    current.hello();
    current.answer('occupied');
    expect(current.sent.map(r => r.t)).toEqual(['link.query']);
    const count = sockets.length;
    advance(delay * 1000 - 1);
    expect(sockets).toHaveLength(count);
    advance(1);
    expect(sockets).toHaveLength(count + 1);
  }
});

it.each([undefined, true, '1', 2])('resumes legacy only at the original D on rollback to offer %s', linkQuery => {
  const { sockets, advance } = querySite();
  sockets[0].admit();
  sockets[0].peer.onError(new Error('loss'));
  sockets[0].peer.onClose('ws-close-1000');
  advance(0);
  sockets[1].hello();
  sockets[1].answer('occupied');
  advance(1000);
  sockets[2].hello({ linkQuery });
  expect(sockets[2].sent).toEqual([]);
  expect(sockets[2].close).toHaveBeenCalledOnce();
  advance(45_999);
  expect(sockets).toHaveLength(3);
  advance(1);
  sockets[3].hello({ linkQuery });
  expect(sockets[3].sent).toMatchObject([{ t: 'auth', s: 1 }]);
});

it.each(['query', 'auth'])('retries an expired challenge during %s on a fresh socket', phase => {
  const { sockets, advance } = querySite();
  sockets[0].hello();
  if (phase === 'auth') sockets[0].answer('clear');
  sockets[0].receive('err', { code: 'challenge-expired', retryable: false });
  advance(1000);
  expect(sockets).toHaveLength(2);
  sockets[1].hello();
  expect(sockets[1].sent.map(r => r.t)).toEqual(['link.query']);
  expect(sockets[1].sent[0].signature).not.toEqual(sockets[0].sent[0].signature);
});

it('never uses a late hello and keeps the 30 second quarantine floor', () => {
  const { sockets, advance, client } = querySite();
  sockets[0].hello();
  sockets[0].answer('occupied');
  advance(1000);
  advance(2000, false);
  sockets[1].hello();
  expect(sockets[1].sent).toEqual([]);
  expect(sockets[1].close).toHaveBeenCalledOnce();
  advance(1000);
  sockets[2].hello();
  sockets[2].receive('err', { code: 'node-quarantined', retryable: false });
  advance(29_999);
  expect(sockets).toHaveLength(3);
  expect(client.getAuthority()).toBeNull();
  advance(1);
  expect(sockets).toHaveLength(4);
});

it('asks on a fresh offer immediately after a crash during polling', () => {
  const { sockets, advance, start } = querySite();
  sockets[0].admit();
  advance(3000);
  sockets[0].peer.onClose();
  advance(0);
  sockets[1].hello();
  sockets[1].answer('occupied');
  const replacement = start();
  advance(0);
  expect(sockets).toHaveLength(3);
  sockets[2].admit();
  expect(replacement.getState()).toBe('ready');
  expect(sockets[2].sent.map(r => r.t)).toEqual(['link.query', 'auth', 'state.applied']);
});
