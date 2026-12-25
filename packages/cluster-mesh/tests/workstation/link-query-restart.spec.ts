import { expect, it } from 'vitest';
import { readTrunkPongAnchorBootMs } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { querySite } from './fixtures/query-site.js';

it.each(['auth', 'state.applied'])('keeps the window across a worker stop before the reply to %s', phase => {
  const { client, sockets, advance, box, start } = querySite();
  sockets[0].admit(true, 120_000, true);
  sockets[0].peer.onClose('ws-close-1000');
  advance(1000);
  if (phase === 'auth') sockets[1].hello({ linkQuery: undefined });
  else sockets[1].admit(false, 120_000, true);
  expect(sockets[1].sent.at(-1)?.t).toBe(phase);
  advance(2000);
  client.stop();
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(103_000);
  const next = start();
  advance(0);
  sockets[2].hello({ linkQuery: undefined });
  expect(sockets[2].sent).toEqual([]);
  advance(46_999);
  expect(sockets).toHaveLength(3);
  advance(1);
  sockets[3].admit(true, 120_000, true);
  expect(next.getState()).toBe('ready');
  next.stop();
});

it('preserves the original legacy window when a discovery failure is followed by a stop', () => {
  const { sockets, advance, box, start } = querySite();
  sockets[0].admit(true, 120_000, true);
  sockets[0].peer.onError(new Error('unclean'));
  const anchor = readTrunkPongAnchorBootMs(box.root);
  expect(anchor).toBe(100_000);
  const replacement = start();
  advance(0);
  sockets[1].peer.onError(new Error('502'));
  replacement.stop();
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(anchor);
  const next = start();
  advance(0);
  sockets[2].hello({ linkQuery: undefined });
  expect(sockets[2].sent).toEqual([]);
  advance(46_999);
  expect(sockets).toHaveLength(3);
  advance(1);
  sockets[3].admit(true, 120_000, true);
  expect(next.getState()).toBe('ready');
  next.stop();
});

it('disarms only the unused pre-dial guard on a refusal before hello after a clean stop', () => {
  const { sockets, advance, box, client } = querySite();
  sockets[0].admit(true, 120_000, true);
  sockets[0].peer.onClose('ws-close-1000');
  advance(1000);
  sockets[1].receive('err', { code: 'recovery-required', retryable: false });
  expect(readTrunkPongAnchorBootMs(box.root)).toBeNull();
  advance(2000);
  sockets[2].admit(true, 120_000, true);
  expect(client.getState()).toBe('ready');
  client.stop();
});

it('polls an unreadable clock before a fresh dial without relying on wall time', () => {
  const { client, store, start, advance, sockets } = querySite();
  client.stop();
  const boot = store.readBootMs;
  store.readBootMs = () => NaN;
  const replacement = start();
  advance(8000);
  expect(sockets).toHaveLength(1);
  expect(replacement.getAuthority()).toBeNull();
  store.readBootMs = boot;
  advance(1000);
  sockets[1].hello();
  expect(sockets[1].sent).toMatchObject([{ t: 'link.query', s: 1 }]);
});

it('retains the old anchor when stopped while another socket is asking', () => {
  const { client, sockets, advance, box } = querySite();
  sockets[0].admit();
  sockets[0].peer.onClose('ws-close-1000');
  advance(0);
  sockets[1].hello();
  const anchor = readTrunkPongAnchorBootMs(box.root);
  client.stop();
  sockets[1].answer('clear');
  advance(60_000);
  expect(sockets).toHaveLength(2);
  expect(sockets[1].sent.map(r => r.t)).toEqual(['link.query']);
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(anchor);
});

it.each([undefined, true, '1', 0])('leaves only a closed socket on an old site after restart, offer %s', linkQuery => {
  const { sockets, advance, start, box } = querySite();
  sockets[0].hello({ linkQuery: undefined });
  sockets[0].peer.onError(new Error('lost'));
  const anchor = readTrunkPongAnchorBootMs(box.root);
  advance(100, false);
  const replacement = start();
  advance(0);
  expect(sockets).toHaveLength(2);
  sockets[1].hello({ linkQuery });
  expect(sockets[1].sent).toEqual([]);
  expect(sockets[1].close).toHaveBeenCalledOnce();
  sockets[1].peer.onClose('ws-close-1000');
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(anchor);
  expect(replacement.getAuthority()).toBeNull();
  advance(46_899);
  expect(sockets).toHaveLength(2);
  advance(1);
  sockets[2].hello({ linkQuery });
  expect(sockets[2].sent).toMatchObject([{ t: 'auth', s: 1 }]);
});

it.each(['timeout', 'error', 'close'])('does not repeat discovery or lose the crash guard after %s', failure => {
  const { sockets, advance, start, box } = querySite();
  sockets[0].hello({ linkQuery: undefined });
  sockets[0].peer.onError(new Error('lost'));
  const anchor = readTrunkPongAnchorBootMs(box.root);
  start();
  advance(0);
  expect(sockets).toHaveLength(2);
  if (failure === 'error') sockets[1].peer.onError(new Error('lost'));
  if (failure === 'close') sockets[1].peer.onClose('ws-close-1000');
  advance(2000);
  sockets[1].hello();
  expect(sockets[1].sent).toEqual([]);
  expect(sockets[1].close).toHaveBeenCalledOnce();
  advance(44_999);
  expect(sockets).toHaveLength(2);
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(anchor);
  advance(1);
  sockets[2].hello();
  expect(sockets[2].sent).toMatchObject([{ t: 'link.query', s: 1 }]);
});
