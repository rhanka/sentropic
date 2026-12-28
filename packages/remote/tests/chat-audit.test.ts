import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit, type BrokerReceipt } from '../src/audit/broker.ts';
import { WriteAheadAuditGate } from '../src/broker/operation-authorizer.ts';

for (const kind of ['sx-input', 'sx-permission', 'sx-claude'] as const) {
  test(kind + ' writes only correlated metadata and fails closed on storage loss', async () => {
    const rows: BrokerReceipt[] = [];
    let available = true;
    const audit = new BrokerAudit({
      log: row => rows.push(row), metric: row => rows.push(row),
      audit: {
        isReady: () => true,
        async append(row) {
          if (!available) throw new Error('storage offline');
          rows.push(row);
        },
      },
    });
    const gate = new WriteAheadAuditGate({ audit, brokerIdentity: () => ({ brokerGeneration: 2, bootId: 'b' }) });
    const opId = gate.newOpId();
    const extra = {
      opId, byteCount: 42, text: 'private', argsDigest: 'private', reason: 'private', requestId: 'private',
      inputId: 'private', jti: 'private', grant: 'private', address: 'private', inSeq: 4,
    };
    assert.equal(await gate.commitIntent(`${kind}-intent`, extra), true);
    gate.recordOutcome(`${kind}-outcome`, { ...extra, outcome: 'uncertain', reason: 'timeout' });
    await audit.flush();
    assert.deepEqual(new Set(rows.map(r => r.phase)), new Set(['intent', 'outcome']));
    for (const row of rows) {
      assert.equal(row.opId, opId);
      // The size of an answer would tell its decision or its option: only a message keeps it.
      assert.equal(row.byteCount, kind === 'sx-input' ? 42 : undefined);
      assert.equal(row.brokerGeneration, '2');
      assert.equal(row.reason, row.phase === 'intent' ? undefined : 'timeout');
      assert.equal(row.inSeq, undefined);
      assert.doesNotMatch(JSON.stringify(row), /private/);
    }
    available = false;
    assert.equal(await gate.commitIntent(`${kind}-intent`, { opId: gate.newOpId() }), false);
    assert.equal(gate.isHealthy(), false);
    gate.close();
  });
}
