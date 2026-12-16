import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { AuditPgSink } from '../src/audit/pg-sink.ts';
import { WriteAheadAuditGate } from '../src/broker/operation-authorizer.ts';
import { Clock } from './fixtures/broker/scenario.ts';

/**
 * BLOCKER-2 (M6, SAT-18): every broker intent and outcome is stamped with the
 * claimed (generation, boot) identity at the write-ahead gate — the single
 * choke point — or carries nothing when unclaimed. A caller-supplied
 * generation can never override the stamp, and the PostgreSQL sink binds the
 * stamped columns positionally into `audit.events`.
 */
function captureGate(options: {
  brokerIdentity?: () => { brokerGeneration: number; bootId: string } | undefined;
  batch?: boolean;
}) {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const sink = {
    isReady: () => true,
    append: async (receipt: BrokerReceipt) => { receipts.push(receipt); },
  };
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: sink });
  const gate = new WriteAheadAuditGate({
    audit,
    timeoutMs: 50,
    termInBatchMs: 0,
    ...(options.brokerIdentity ? { brokerIdentity: options.brokerIdentity } : {}),
  });
  return { clock, receipts, gate };
}

test('BLOCKER-2: the gate stamps intents and outcomes with the claimed identity', async () => {
  const { gate, receipts } = captureGate({
    brokerIdentity: () => ({ brokerGeneration: 7, bootId: 'boot-live-1' }),
  });
  assert.equal(await gate.commitIntent('term-ctl-intent', { opId: 'op-1', connectionId: 'c' }), true);
  gate.recordOutcome('term-ctl-outcome', { opId: 'op-1', outcome: 'applied' });
  await new Promise((r) => setTimeout(r, 10));
  const intent = receipts.find((r) => r.event === 'term-ctl-intent');
  assert.equal(intent?.brokerGeneration, '7', 'MINOR-3: decimal text, never a JSON number');
  assert.equal(intent?.bootId, 'boot-live-1');
  const outcome = receipts.find((r) => r.event === 'term-ctl-outcome');
  assert.equal(outcome?.brokerGeneration, '7');
  assert.equal(outcome?.bootId, 'boot-live-1');
  gate.close();
});

test('BLOCKER-2: a caller-supplied generation never overrides the choke-point stamp', async () => {
  const { gate, receipts } = captureGate({
    brokerIdentity: () => ({ brokerGeneration: 7, bootId: 'boot-live-1' }),
  });
  assert.equal(
    await gate.commitIntent('term-ctl-intent', {
      opId: 'op-2', brokerGeneration: 3, bootId: 'boot-stale-9',
    }),
    true,
  );
  await new Promise((r) => setTimeout(r, 10));
  const intent = receipts.find((r) => r.opId === 'op-2');
  assert.equal(intent?.brokerGeneration, '7', 'the choke-point stamp wins, as decimal text');
  assert.equal(intent?.bootId, 'boot-live-1');
  gate.close();
});

test('BLOCKER-2: without a claimed identity the gate stamps nothing', async () => {
  const { gate, receipts } = captureGate({});
  assert.equal(await gate.commitIntent('term-ctl-intent', { opId: 'op-3' }), true);
  await new Promise((r) => setTimeout(r, 10));
  const intent = receipts.find((r) => r.opId === 'op-3');
  assert.equal('brokerGeneration' in (intent ?? {}), false);
  assert.equal('bootId' in (intent ?? {}), false);
  gate.close();
});

test('BLOCKER-2: the batched term.in path carries the stamp too', async () => {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({
    log: () => {}, metric: () => {},
    audit: { isReady: () => true, append: async (r: BrokerReceipt) => { receipts.push(r); } },
  });
  const gate = new WriteAheadAuditGate({
    audit,
    timeoutMs: 50,
    termInBatchMs: 5,
    brokerIdentity: () => ({ brokerGeneration: 9, bootId: clock.now().toString() + '-boot' }),
  });
  const committed = await gate.commitIntent('term-in-intent', { opId: 'op-4' }, { batch: true });
  assert.equal(committed, true);
  const intent = receipts.find((r) => r.opId === 'op-4');
  assert.equal(intent?.brokerGeneration, '9');
  gate.close();
});

test('BLOCKER-2: the PostgreSQL sink binds generation and boot id into audit.events', async () => {
  const queries: { sql: string; values: unknown[] }[] = [];
  const pool = {
    query: (async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values });
      return { rows: [], rowCount: 1 };
    }) as never,
  };
  const sink = new AuditPgSink<BrokerReceipt>({ pool, now: () => 1_700_000_000_000 });
  await sink.append({
    event: 'term-ctl-intent',
    count: 1,
    opId: 'op-9',
    phase: 'intent',
    brokerGeneration: 7,
    bootId: 'boot-live-1',
  });
  assert.equal(queries.length, 1);
  const [sql, values] = [queries[0].sql, queries[0].values as unknown[]];
  assert.match(sql, /broker_generation/);
  assert.match(sql, /boot_id/);
  // (event, count, payload, op_id, phase, broker_generation, boot_id).
  assert.equal(values[0], 'term-ctl-intent');
  assert.equal(values[3], 'op-9');
  assert.equal(values[4], 'intent');
  assert.equal(values[5], 7);
  assert.equal(values[6], 'boot-live-1');
});
