import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit, maxPending } from '../src/audit/broker.ts';
import { WriteAheadAuditGate } from '../src/broker/operation-authorizer.ts';

/**
 * MAJOR-4: a saturated audit queue fences write control (once per episode)
 * instead of dropping bookkeeping silently while mutations continue. The
 * bounded registry refuses new mutations at capacity; every admitted
 * outcome is still appended. Outcomes share the gate's health: a saturated
 * outcome refuses new mutations through the same transition as a failed
 * intent, and an outcome-append failure fences exactly like saturation.
 */
test('MAJOR-4: audit saturation fences instead of dropping silently', async () => {
  let saturated = 0;
  const appended: string[] = [];
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async (receipt) => {
        appended.push(receipt.opId ?? receipt.event);
        return new Promise<void>(() => {});
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  for (let i = 0; i < maxPending + 10; i++) audit.record('browser-connected', 1, { opId: `op-${i}` });
  // Let the microtask appends start.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(appended.length, maxPending + 10, 'no bookkeeping row is shed at saturation');
  // NEW-MAJOR-2: occupancy alone never fences — only a durable write
  // refused at real capacity (or a failure/stall) does.
  assert.equal(audit.isSaturated(), false, 'occupancy alone never saturates');
  assert.equal(saturated, 0, 'the fence hook does not fire on occupancy');
  const refused = await audit.recordDurable('term-ctl-intent', { opId: 'intent-at-capacity' });
  assert.equal(refused, false, 'a durable intent at real capacity is refused');
  assert.equal(audit.isSaturated(), true, 'refusal at capacity saturates the queue');
  assert.equal(saturated, 1, 'the fence hook fires once for the episode');

  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  assert.equal(gate.isHealthy(), false, 'a newly constructed gate sees existing saturation');
  gate.recordOutcome('term-ctl-outcome', { opId: 'shed-1', outcome: 'applied' });
  assert.equal(gate.isHealthy(), false, 'a saturated outcome fences write control');
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.ok(appended.includes('shed-1'), 'the saturated outcome is still appended, not shed');
});

test('MAJOR-4: an outcome-append failure fences like saturation', async () => {
  let saturated = 0;
  let unavailable = 0;
  const audit = new BrokerAudit({
    log: (receipt) => {
      if (receipt.event === 'audit-unavailable') unavailable += 1;
    },
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        throw new Error('db down');
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  gate.recordOutcome('term-ctl-outcome', { opId: 'fail-1', outcome: 'applied' });
  // The append rejects asynchronously; the fence fires through the same
  // onSaturated transition as saturation.
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.equal(audit.isSaturated(), true, 'a failed outcome append saturates the queue');
  assert.equal(saturated, 1, 'an outcome-append failure fences once per episode');
  assert.ok(unavailable >= 1, 'telemetry fires for the failed outcome');
  // The same transition fences write control: the next durable intent is
  // refused without appending, which flips the gate unhealthy.
  const refused = await gate.commitIntent('term-ctl-intent', { opId: 'intent-after-fail' });
  assert.equal(refused, false, 'a new intent after a failed outcome is refused');
  assert.equal(gate.isHealthy(), false, 'a failed outcome fences write control like a failed intent');
});

test('MAJOR-4: at capacity durable intents are refused instead of shedding', async () => {
  let saturated = 0;
  let appends = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        appends += 1;
        return new Promise<void>(() => {});
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  for (let i = 0; i < maxPending + 10; i++) audit.record('browser-connected');
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(audit.isSaturated(), false, 'occupancy alone never saturates');
  assert.equal(saturated, 0);
  const appendsBefore = appends;
  const refused = await audit.recordDurable('term-ctl-intent', { opId: 'intent-refused' });
  assert.equal(refused, false, 'a new durable intent at capacity is refused');
  assert.equal(saturated, 1, 'the fence fired once for the episode');
  assert.equal(appends, appendsBefore, 'a refused intent appends nothing — it is refused, not shed');
});

test('MAJOR-4: the term.in batch is bounded and flushes at capacity', async () => {
  let appends = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        appends += 1;
      },
    },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 50, termInBatchMs: 10_000 });
  const pending: Promise<boolean>[] = [];
  for (let i = 0; i < 70; i++) {
    pending.push(gate.commitIntent('term-in-intent', { opId: `batch-${i}` }, { batch: true }));
  }
  // With a 10 s batch window, the first 64 flush immediately at the bound
  // instead of waiting for the timer; an unbounded batch would append 0 here.
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  assert.ok(appends >= 64, `the bounded batch flushed ${appends} rows without waiting 10 s`);
  assert.ok(appends <= 70, 'the batch never exceeds the pushed count');
  gate.close();
  const results = await Promise.all(pending);
  assert.ok(results.length === 70, 'every batched intent settles');
  assert.ok(results.slice(0, 64).every((r) => r === true), 'the flushed batch commits');
  assert.ok(results.slice(64).every((r) => r === false), 'the unflushed tail resolves false on close');
});

test('NEW-MAJOR-2: a full healthy batch flush never fires the fence', async () => {
  let saturated = 0;
  let appends = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        appends += 1;
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 500, termInBatchMs: 10_000 });
  const pending: Promise<boolean>[] = [];
  for (let i = 0; i < 64; i++) {
    pending.push(gate.commitIntent('term-in-intent', { opId: `full-${i}` }, { batch: true }));
  }
  const results = await Promise.all(pending);
  assert.ok(results.every((r) => r === true), 'every batched intent commits on a healthy sink');
  assert.equal(appends, 64, 'every batched row is appended');
  assert.equal(saturated, 0, 'onSaturated never fires for a full healthy batch');
  assert.equal(audit.isSaturated(), false);
  assert.equal(gate.isHealthy(), true);
  gate.close();
});

test('NEW-MAJOR-2: an unrelated durable intent during a batch flush commits', async () => {
  let saturated = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 500, termInBatchMs: 10_000 });
  const pending: Promise<boolean>[] = [];
  for (let i = 0; i < 64; i++) {
    pending.push(gate.commitIntent('term-in-intent', { opId: `flush-${i}` }, { batch: true }));
  }
  // The flush starts synchronously on the 64th push; this unrelated intent
  // lands while the 64 appends are in flight on a healthy sink.
  const unrelated = await gate.commitIntent('term-ctl-intent', { opId: 'unrelated-acquire' });
  assert.equal(unrelated, true, 'the unrelated intent commits during the flush');
  const results = await Promise.all(pending);
  assert.ok(results.every((r) => r === true), 'every batched intent commits');
  assert.equal(saturated, 0, 'onSaturated never fires');
  assert.equal(audit.isSaturated(), false);
  assert.equal(gate.isHealthy(), true);
  gate.close();
});

test('NEW-MAJOR-2: real saturation still fences (stalled sink)', async () => {
  let saturated = 0;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => new Promise<void>(() => {}),
    },
    onSaturated: () => { saturated += 1; },
  });
  const stalled = await audit.recordDurable('term-ctl-intent', { opId: 'stalled-1' }, { timeoutMs: 10 });
  assert.equal(stalled, false, 'a stalled append refuses the caller');
  assert.equal(audit.isSaturated(), true, 'a stall saturates the queue');
  assert.equal(saturated, 1, 'the fence fires once');
  const next = await audit.recordDurable('term-ctl-intent', { opId: 'stalled-2' }, { timeoutMs: 10 });
  assert.equal(next, false, 'the next intent is refused while saturated');
  assert.equal(saturated, 1, 'still one fence per episode');
});

test('NEW-MAJOR-2: the fence episode ends only on a deliberate health signal', async () => {
  let saturated = 0;
  let failMode = true;
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async () => {
        if (failMode) throw new Error('db down');
      },
    },
    onSaturated: () => { saturated += 1; },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  gate.recordOutcome('term-ctl-outcome', { opId: 'fail-episode', outcome: 'applied' });
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.equal(audit.isSaturated(), true, 'the failure starts the episode');
  // A concurrent success settles below capacity: the episode must NOT clear.
  failMode = false;
  gate.recordOutcome('term-ctl-outcome', { opId: 'ok-during-episode', outcome: 'applied' });
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.equal(audit.isSaturated(), true, 'a concurrent success does not end the episode');
  assert.equal(saturated, 1, 'no flap, no re-fire');
  failMode = true;
  assert.equal(await gate.probe(), false, 'readiness alone cannot establish durable writes');
  assert.equal(await gate.commitIntent('site-reactivate', {}), false);
  failMode = false;
  assert.equal(await gate.probe(), true);
  assert.equal(audit.isSaturated(), false, 'a committed probe ends the episode');
  assert.equal(gate.isHealthy(), true);
  assert.equal(await gate.commitIntent('site-reactivate', {}), true);
});

test('a failed outcome closes the gate even without a failed intent and defeats an older probe', async () => {
  let finish!: () => void;
  let probes = 0;
  const audit = new BrokerAudit({
    log() {}, metric() {},
    audit: {
      isReady: () => true,
      async append(receipt) {
        if (receipt.event !== 'audit-probe') throw new Error('lost outcome');
        probes++;
        await new Promise<void>(resolve => { finish = resolve; });
      },
    },
  });
  const gate = new WriteAheadAuditGate({ audit });
  audit.record('site-kill-all');
  await audit.flush();
  assert.equal(gate.isHealthy(), false);
  const attempts = [gate.probe(), gate.probe()];
  audit.record('term-ctl-outcome');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes, 1);
  finish();
  assert.deepEqual(await Promise.all(attempts), [false, false]);
  assert.equal(gate.isHealthy(), false);
});

test('an unwritten lease cause survives failed probes and clears after a durable probe', async () => {
  const causes: (string | undefined)[] = [];
  const audit = new BrokerAudit({
    log() {}, metric() {},
    audit: {
      isReady: () => true,
      async append(receipt) {
        if (receipt.event !== 'audit-probe') throw new Error('writer down');
        causes.push(receipt.reason);
        if (causes.length === 1) throw new Error('still down');
      },
    },
  });
  const gate = new WriteAheadAuditGate({ audit });
  await audit.record('broker-authority-expired', 1, { reason: 'timeout' });
  assert.equal(await gate.probe(), false);
  assert.equal(await gate.probe(), true);
  await audit.record('site-kill-all');
  assert.equal(await gate.probe(), true);
  assert.deepEqual(causes, ['timeout', 'timeout', undefined]);
});

test('a timed-out probe cannot reopen the gate with a late commit', async () => {
  let finish!: () => void;
  const audit = new BrokerAudit({
    log() {}, metric() {},
    audit: {
      isReady: () => true,
      async append(receipt) {
        if (receipt.event !== 'audit-probe') throw new Error('lost intent');
        await new Promise<void>(resolve => { finish = resolve; });
      },
    },
  });
  const gate = new WriteAheadAuditGate({ audit, timeoutMs: 10 });
  assert.equal(await gate.commitIntent('term-in-intent', {}), false);
  assert.equal(await gate.probe(), false);
  finish();
  await audit.flush();
  assert.equal(gate.isHealthy(), false);
});
