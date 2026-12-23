import { expect, it } from 'vitest';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readPublishedQualifiedClock } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';

it.each([true, false])('withdraws before draining and keeps only a live renewal (timers first = %s)', async timers => {
  const { advance, renew, send, client, open, store, box, sent } = await rollingLink();
  advance(8000, timers);
  renew(7800);
  renew(9800);
  send('ping', { at: epoch + 7900 });
  renew(11800);
  await Promise.resolve();
  advance(49);
  expect(readRunnerAuthority(store).state).toBe('invalid');
  expect(readPublishedQualifiedClock(box).state).toBe('absent');
  expect(client.getAuthority()).toBeNull();
  expect(client.sendControl(0, { t: 'ping', at: epoch })).toBe(false);
  expect(sent).toEqual([]);
  advance(1);
  await Promise.resolve();
  expect(client.getState()).toBe('ready');
  expect(client.getAuthority()).not.toBeNull();
  expect(readRunnerAuthority(store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 11800 } });
  expect(sent).toEqual(['pong']);
  expect(open).toHaveBeenCalledTimes(1);
  advance(3750);
  expect(client.getState()).toBe('disconnected');
});
