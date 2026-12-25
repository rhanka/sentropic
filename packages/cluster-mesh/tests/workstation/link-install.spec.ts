import { expect, it } from 'vitest';
import { readTrunkPongAnchorBootMs } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { querySite } from './fixtures/query-site.js';

function installedSite() {
  const site = querySite();
  const last = () => site.sockets.at(-1)!;
  const admit = () => {
    last().admit(true, 120_000, true);
    expect(site.client.getState()).toBe('ready');
  };
  function retry(ms: number) {
    const before = site.sockets.length;
    site.advance(ms - 1);
    expect(site.sockets).toHaveLength(before);
    expect(site.client.getAuthority()).toBeNull();
    site.advance(1);
    expect(site.sockets).toHaveLength(before + 1);
  }
  admit();
  return { ...site, last, admit, retry };
}

it('reconnects on the next ordinary retry after each of two eight-second installs', () => {
  const { last, retry, admit, advance, client, box } = installedSite();
  for (let install = 0; install < 2; install++) {
    last().peer.onClose('ws-close-1000');
    for (const delay of [1000, 2000, 4000]) {
      retry(delay);
      expect(last().sent).toEqual([]);
      if (delay === 2000) last().peer.onClose('ws-close-1006'); // Proxy upgraded, no hello.
      else last().peer.onError(new Error('502'));
      expect(readTrunkPongAnchorBootMs(box.root)).toBeNull();
    }
    advance(1000); // Site ready at second eight. Next retry at second fifteen.
    retry(7000);
    admit();
  }
  client.stop();
});

it('can restart between failed dials without inheriting an unused crash guard', () => {
  const { last, retry, start, sockets } = installedSite();
  last().peer.onError(new Error('closing'));
  last().peer.onClose('ws-close-1000');
  retry(1000);
  last().peer.onError(new Error('502'));
  const replacement = start();
  expect(sockets).toHaveLength(3);
  last().admit(true, 120_000, true);
  expect(replacement.getState()).toBe('ready');
  replacement.stop();
});

it('does not create a window when the machine sleeps on a proxy socket before hello', () => {
  const { last, retry, advance, client, admit } = installedSite();
  last().peer.onClose('ws-close-1000');
  retry(1000);
  advance(9000, false);
  expect(client.resumeRecovery().holdOffMs).toBe(0);
  advance(0);
  admit();
  client.stop();
});

it('keeps an unclean loss across failed probes, sleep and rollback to a legacy site', () => {
  const { sockets, advance, box, client } = querySite();
  sockets[0].admit();
  sockets[0].peer.onError(new Error('cut'));
  const anchor = readTrunkPongAnchorBootMs(box.root);
  advance(0);
  sockets[1].peer.onError(new Error('502'));
  advance(1000);
  sockets[2].peer.onClose('ws-close-1000');
  advance(15_000, false);
  advance(0);
  sockets[3].hello({ linkQuery: undefined });
  expect(sockets[3].sent).toEqual([]);
  expect(readTrunkPongAnchorBootMs(box.root)).toBe(anchor);
  advance(30_999);
  expect(sockets).toHaveLength(4);
  advance(1);
  sockets[4].admit(true, 120_000, true);
  expect(client.getState()).toBe('ready');
  client.stop();
});

it('holds off if a proxy closes after the site may have activated but before state.active arrives', () => {
  const { client, last, retry, admit, advance } = installedSite();
  last().peer.onClose('ws-close-1000');
  retry(1000);
  last().admit(false, 120_000, true);
  advance(3000);
  last().peer.onClose('ws-close-1000');
  retry(47_000);
  admit();
  client.stop();
});

it.each(['error', 'proxy close', 'sleep', 'query rollback'])('protects an unanswered auth after %s', loss => {
  const { client, last, retry, admit, advance } = installedSite();
  last().peer.onClose('ws-close-1000');
  retry(1000);
  if (loss === 'query rollback') {
    last().hello();
    last().answer('clear');
  } else last().hello({ linkQuery: undefined });
  expect(last().sent.at(-1)?.t).toBe('auth');
  advance(4000);
  if (loss === 'sleep') expect(client.resumeRecovery().holdOffMs).toBe(47_000);
  if (loss === 'error') last().peer.onError(new Error('lost ready'));
  last().peer.onClose('ws-close-1000'); // Even a delayed proxy reply cannot resolve this.
  if (loss === 'query rollback') {
    retry(2000);
    last().hello({ linkQuery: undefined });
    expect(last().sent).toEqual([]);
  }
  retry(loss === 'query rollback' ? 45_000 : 47_000);
  admit();
  client.stop();
});
