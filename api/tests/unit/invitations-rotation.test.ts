import { describe, expect, it } from 'vitest';
import { INVITE_WINDOW_MS, inviteDeliveryDisposition, inviteExpiresAt } from '../../src/services/identity/cm-invite-rotation';

const HOUR = 3_600_000;
const enqueuedAt = Date.parse('2026-11-30T00:00:00.000Z');
const expiresAt = enqueuedAt + 72 * HOUR;

describe('N5 single window and disposition', () => {
  it('RED: window is fixed at 72 hours from enqueue', () => {
    expect(INVITE_WINDOW_MS).toBe(72 * HOUR);
    expect(inviteExpiresAt(enqueuedAt)).toBe(expiresAt);
  });

  it('RED: failures 1-4 retry at 1, 5, 30 and 120 minutes', () => {
    const delays = [60_000, 300_000, 1_800_000, 7_200_000];
    delays.forEach((delayMs, failures) => {
      const nowMs = enqueuedAt;
      expect(inviteDeliveryDisposition({ failures, nowMs, expiresAtMs: expiresAt }))
        .toEqual({ action: 'retry', delayMs, nextAttemptAtMs: nowMs + delayMs });
    });
  });

  it('RED: fifth failure stops instead of answering a six-hour delay', () => {
    expect(inviteDeliveryDisposition({ failures: 4, nowMs: enqueuedAt, expiresAtMs: expiresAt }))
      .toEqual({ action: 'stop' });
    expect(inviteDeliveryDisposition({ failures: 9, nowMs: enqueuedAt, expiresAtMs: expiresAt }))
      .toEqual({ action: 'stop' });
  });

  it('RED: no retry is scheduled at or after expiry', () => {
    expect(inviteDeliveryDisposition({ failures: 0, nowMs: expiresAt - 30_000, expiresAtMs: expiresAt }))
      .toEqual({ action: 'stop' });
    expect(inviteDeliveryDisposition({ failures: 0, nowMs: expiresAt, expiresAtMs: expiresAt }))
      .toEqual({ action: 'stop' });
    expect(inviteDeliveryDisposition({ failures: 3, nowMs: expiresAt - 7_200_000, expiresAtMs: expiresAt }))
      .toEqual({ action: 'stop' });
  });
});
