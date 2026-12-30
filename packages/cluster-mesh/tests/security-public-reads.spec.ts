import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createReadGate, type ReadDecision, type ReadPolicy } from '../src/security/public-reads.js';

const policy: ReadPolicy = {
  version: 1, route: 'pages-public-content', addressSource: 'traefik-real-ip', paused: false,
  all: { perSecond: 2, burst: 3, inFlight: 2 },
  page: { perSecond: 1, burst: 1, inFlight: 1 },
  visitor: { perSecond: 1, burst: 1, inFlight: 1 },
  visitorPauseSeconds: 2, retrySeconds: 5, maxKeysPerMap: 2, lookupTimeoutMs: 2000,
};

function admitted(decision: ReadDecision) {
  assert.ok('release' in decision, JSON.stringify(decision));
  return decision.release;
}

test('refills all and page buckets independently without debiting on refusal', () => {
  let now = 0;
  const gate = createReadGate({ ...policy, maxKeysPerMap: 4 }, () => now);
  admitted(gate({ page: 'a' }))();
  assert.deepEqual(gate({ page: 'a' }), { status: 429, reason: 'page_rate', retryAfter: 1 });
  admitted(gate({ page: 'b' }))();
  admitted(gate({ page: 'c' }))();
  assert.deepEqual(gate({ page: 'd' }), { status: 429, reason: 'all_rate', retryAfter: 1 });
  now = 1000;
  admitted(gate({ page: 'a' }))();
  admitted(gate({ page: 'b' }))();
  now = 2000;
  admitted(gate({ page: 'a' }))();
  admitted(gate({ page: 'b' }))();

  const global = createReadGate({ ...policy, all: { perSecond: 1, burst: 1, inFlight: 2 } }, () => now);
  admitted(global({ page: 'a' }))();
  assert.deepEqual(global({ page: 'b' }), { status: 429, reason: 'all_rate', retryAfter: 1 });
  now += 1000;
  admitted(global({ page: 'b' }))();
});

test('releases each concurrency place once and charges no tokens for busy requests', () => {
  const limit = { perSecond: 10, burst: 5, inFlight: 1 };
  const gate = createReadGate({
    ...policy, all: { ...limit, burst: 6, inFlight: 2 }, page: limit, visitor: limit, maxKeysPerMap: 3,
  }, () => 0);
  const first = admitted(gate({ page: 'a', visitor: '1' }));
  const busy = { status: 503, reason: 'busy', retryAfter: 5 };
  assert.deepEqual(gate({ page: 'a', visitor: '2' }), busy);
  assert.deepEqual(gate({ page: 'b', visitor: '1' }), busy);
  const second = admitted(gate({ page: 'b', visitor: '2' }));
  assert.deepEqual(gate({ page: 'c' }), busy);
  first();
  const third = admitted(gate({ page: 'a', visitor: '1' }));
  first();
  assert.deepEqual(gate({ page: 'a', visitor: '1' }), busy);
  second();
  third();
  admitted(gate({ page: 'a', visitor: '1' }))();
  admitted(gate({ page: 'b', visitor: '2' }))();
  admitted(gate({ page: 'b', visitor: '2' }))();
  assert.deepEqual(gate({ page: 'b', visitor: '2' }), { status: 429, reason: 'all_rate', retryAfter: 1 });
});

test('shares a visitor budget across pages and expires a pause without extending it', () => {
  let now = 0;
  const gate = createReadGate(policy, () => now);
  admitted(gate({ page: 'a', visitor: '1' }))();
  assert.deepEqual(gate({ page: 'b', visitor: '1' }), { status: 429, reason: 'visitor_rate', retryAfter: 2 });
  admitted(gate({ page: 'b', visitor: '2' }))();
  now = 1950;
  assert.deepEqual(gate({ page: 'a', visitor: '1' }), { status: 429, reason: 'visitor_pause', retryAfter: 1 });
  now = 2000;
  admitted(gate({ page: 'a', visitor: '1' }))();
});

test('bounds each key map and reclaims only refilled, idle, unpaused entries', () => {
  let now = 0;
  const gate = createReadGate({ ...policy, maxKeysPerMap: 1 }, () => now);
  const release = admitted(gate({ page: 'a', visitor: '1' }));
  const full = { status: 503, reason: 'key_capacity', retryAfter: 5 };
  assert.deepEqual(gate({ page: 'b' }), full);
  assert.deepEqual(gate({ page: 'a', visitor: '2' }), full);
  assert.deepEqual(gate({ page: 'a', visitor: '1' }), { status: 429, reason: 'visitor_rate', retryAfter: 2 });
  now = 1000;
  assert.deepEqual(gate({ page: 'b' }), full);
  release();
  assert.deepEqual(gate({ page: 'a', visitor: '2' }), full);
  now = 2000;
  admitted(gate({ page: 'b', visitor: '2' }))();
});

test('pauses the whole route', () => {
  const gate = createReadGate({ ...policy, paused: true }, () => 0);
  assert.deepEqual(gate({ page: 'a' }), { status: 503, reason: 'paused', retryAfter: 5 });
});
