import { afterEach, describe, expect, it } from 'vitest';
import { createWorkstationMailboxPort, type MessagingProductContext } from '../src/index.js';
import { putRequest, productContext } from './messaging-fixture.js';
import {
  activeMessagingBackends, closeAllMessagingFixtures, openMessagingFixture,
} from './messaging-durable-fixture.js';

const otherContext: MessagingProductContext = {
  ...productContext, principalId: 'other-principal', authenticationEvidenceRef: 'auth-other',
};
const durableBackends = activeMessagingBackends().filter((b) => b !== 'memory');

afterEach(async () => { await closeAllMessagingFixtures(); });

describe.each(durableBackends)('durable messaging guarantees (%s)', (backend) => {
  it('persists messages, leases, sequences, tombstones, and drain cursors across restart', async () => {
    const fixture = await openMessagingFixture(backend);
    const durable = fixture.durable!;
    await durable.put(putRequest('persist-1'));
    await durable.put(putRequest('persist-2'));
    const popped = await durable.pop({ context: productContext, mailboxId: 'mailbox-1' });
    if (!popped.ok || popped.outcome !== 'delivery') throw new Error('Expected delivery');

    const acquired = await durable.acquire({ sourceId: 'src-1', workerId: 'w-1', leaseMs: 100 });
    if (!acquired.ok) throw new Error('Expected fence');
    const imported = await durable.importBatch({
      context: productContext, fence: acquired.fence, expectedCursor: null,
      batch: {
        sourceId: 'src-1', sourceEpoch: 'ep-1', after: null, exhausted: false,
        nextCursor: { sourceId: 'src-1', sourceEpoch: 'ep-1', position: '1' },
        records: [{
          nativeMessageId: 'n-1',
          cursorAfter: { sourceId: 'src-1', sourceEpoch: 'ep-1', position: '1' },
          destination: { kind: 'mailbox', mailboxId: 'mailbox-1' },
          payload: { contentType: 'application/json', value: { ok: true } },
        }],
      },
    });
    expect(imported).toMatchObject({ ok: true, outcome: 'advanced', imported: 1 });

    await fixture.reopen();
    const reopened = fixture.durable!;
    const ack = {
      context: productContext, deliveryId: popped.delivery.deliveryId,
      leaseId: popped.delivery.lease.leaseId, ackIdempotencyKey: 'ack-persist-1',
      disposition: { kind: 'processed' as const },
    };
    await expect(reopened.ack(ack)).resolves.toEqual({ ok: true, outcome: 'acked' });
    await expect(reopened.ack(ack)).resolves.toEqual({ ok: true, outcome: 'idempotent_replay' });
    const next = await reopened.pop({ context: productContext, mailboxId: 'mailbox-1' });
    expect(next).toMatchObject({ ok: true, delivery: { mailboxSequence: 2, message: { idempotencyKey: 'persist-2' } } });
    fixture.advance(101);
    const reacquired = await reopened.acquire({ sourceId: 'src-1', workerId: 'w-2', leaseMs: 100 });
    expect(reacquired).toMatchObject({
      ok: true, fence: { generation: 2 },
      cursor: { sourceId: 'src-1', sourceEpoch: 'ep-1', position: '1' },
    });
  });

  it('enforces owner-principal binding fail-closed on pop, ack, subscribe, health, and purge', async () => {
    const fixture = await openMessagingFixture(backend);
    const durable = fixture.durable!;
    await durable.bindMailboxOwner('mailbox-1', productContext.principalId);
    await expect(durable.bindMailboxOwner('mailbox-1', 'other-principal')).rejects.toThrow();
    expect(await durable.mailboxOwner('mailbox-1')).toBe(productContext.principalId);
    await durable.put(putRequest('owned-1'));

    await expect(durable.pop({ context: otherContext, mailboxId: 'mailbox-1' }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(durable.subscribe({ context: otherContext, mailboxId: 'mailbox-1' }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(durable.mailboxHealth({ context: otherContext, mailboxId: 'mailbox-1' }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(durable.purgeMailbox({ context: otherContext, mailboxId: 'mailbox-1' }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });

    const popped = await durable.pop({ context: productContext, mailboxId: 'mailbox-1' });
    if (!popped.ok || popped.outcome !== 'delivery') throw new Error('Expected delivery');
    await expect(durable.ack({
      context: otherContext, deliveryId: popped.delivery.deliveryId,
      leaseId: popped.delivery.lease.leaseId, ackIdempotencyKey: 'stolen-ack',
      disposition: { kind: 'processed' },
    })).resolves.toEqual({ ok: false, reason: 'forbidden' });
  });

  it('exposes pop/ack/health-only workstation port and tracks quarantine & expiry counts without bodies', async () => {
    const fixture = await openMessagingFixture(backend);
    const durable = fixture.durable!;
    const workstation = createWorkstationMailboxPort(durable);
    expect(Object.keys(workstation).sort()).toEqual(['ack', 'mailboxHealth', 'pop']);

    await durable.put(putRequest('secret-body-bad', {
      payload: { contentType: 'application/json', value: { secret: 'DO_NOT_LEAK' } },
    }));
    await durable.put(putRequest('will-expire', { expiresAt: '2030-01-01T00:00:00.050Z' }));
    const popped = await workstation.pop({ context: productContext, mailboxId: 'mailbox-1' });
    if (!popped.ok || popped.outcome !== 'delivery') throw new Error('Expected delivery');

    const quarantined = await workstation.ack({
      context: productContext, deliveryId: popped.delivery.deliveryId,
      leaseId: popped.delivery.lease.leaseId, ackIdempotencyKey: 'q-1',
      disposition: { kind: 'quarantined', reason: 'invalid_schema' },
    });
    expect(quarantined).toEqual({ ok: true, outcome: 'acked' });

    fixture.advance(200);
    const health = await workstation.mailboxHealth({
      context: productContext, mailboxId: 'mailbox-1', resetExpired: true,
    });
    expect(health).toEqual({
      ok: true,
      health: { pending: 0, oldestPendingAt: null, expiredSinceLastPop: 1, quarantined: 1 },
    });
    expect(JSON.stringify(health)).not.toContain('DO_NOT_LEAK');
    const afterReset = await workstation.mailboxHealth({ context: productContext, mailboxId: 'mailbox-1' });
    expect(afterReset).toMatchObject({ ok: true, health: { expiredSinceLastPop: 0, quarantined: 1 } });
  });

  it('purges registration messages including leased deliveries on close', async () => {
    const fixture = await openMessagingFixture(backend);
    const durable = fixture.durable!;
    await durable.putWithRegistration(putRequest('reg-a-1'), 'reg-a');
    await durable.putWithRegistration(putRequest('reg-b-1'), 'reg-b');
    const popped = await durable.pop({ context: productContext, mailboxId: 'mailbox-1' });
    if (!popped.ok || popped.outcome !== 'delivery') throw new Error('Expected leased delivery');

    const purged = await durable.purgeRegistration('reg-a');
    expect(purged).toEqual({ ok: true, purgedDeliveries: 1, purgedMessages: 1 });
    await expect(durable.ack({
      context: productContext, deliveryId: popped.delivery.deliveryId,
      leaseId: popped.delivery.lease.leaseId, ackIdempotencyKey: 'late-ack',
      disposition: { kind: 'processed' },
    })).resolves.toEqual({ ok: false, reason: 'delivery_not_found' });
    const remaining = await durable.pop({ context: productContext, mailboxId: 'mailbox-1' });
    expect(remaining).toMatchObject({ ok: true, delivery: { message: { idempotencyKey: 'reg-b-1' } } });
  });
});
