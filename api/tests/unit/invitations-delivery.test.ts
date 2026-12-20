import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INVITE_SEND_DEADLINE_MS, INVITE_SEND_RETRY_DELAYS_MS, isInviteDeliveryAutostartEnabled } from
  '../../src/services/identity/cm-invite-delivery';
import { inviteDeliveryDisposition } from '../../src/services/identity/cm-invite-rotation';
import { sendTransactionalEmail } from '../../src/services/scw-tem-client';

describe('N18 delivery schedule', () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const far = now + 72 * 3_600_000;

  it('pins the 20-second send deadline and the 1, 5, 30 and 120 minute delays', () => {
    expect(INVITE_SEND_DEADLINE_MS).toBe(20_000);
    expect(INVITE_SEND_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000]);
  });

  it('decides every failure row through the single N5 disposition', () => {
    expect(inviteDeliveryDisposition({ failureOrdinal: 1, nowMs: now, expiresAtMs: far }))
      .toEqual({ action: 'retry', delayMs: 60_000, nextAttemptAtMs: now + 60_000 });
    expect(inviteDeliveryDisposition({ failureOrdinal: 4, nowMs: now, expiresAtMs: far }))
      .toEqual({ action: 'retry', delayMs: 7_200_000, nextAttemptAtMs: now + 7_200_000 });
    expect(inviteDeliveryDisposition({ failureOrdinal: 5, nowMs: now, expiresAtMs: far }))
      .toEqual({ action: 'stop', reason: 'fifth-failure' });
    expect(inviteDeliveryDisposition({ failureOrdinal: 1, nowMs: now, expiresAtMs: now + 30_000 }))
      .toEqual({ action: 'stop', reason: 'expired' });
  });
});

describe('N18 TEM abort signal', () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('passes the caller signal to the TEM fetch', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(
      { emails: [{ message_id: 'mid-1' }] }), { status: 200 }));
    const controller = new AbortController();
    // The signal parameter lands in N18c; the cast keeps this RED tree compiling.
    await sendTransactionalEmail({ to: 'user@example.com', subject: 's', text: 't',
      signal: controller.signal } as unknown as Parameters<typeof sendTransactionalEmail>[0]);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
  });
});

describe('invite delivery autostart', () => {
  it('defaults to enabled and disables only when INVITE_DELIVERY_AUTOSTART is false', () => {
    expect(isInviteDeliveryAutostartEnabled({})).toBe(true);
    expect(isInviteDeliveryAutostartEnabled({ INVITE_DELIVERY_AUTOSTART: '' })).toBe(true);
    expect(isInviteDeliveryAutostartEnabled({ INVITE_DELIVERY_AUTOSTART: 'true' })).toBe(true);
    expect(isInviteDeliveryAutostartEnabled({ INVITE_DELIVERY_AUTOSTART: 'false' })).toBe(false);
  });
});
