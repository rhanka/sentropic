import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { computeInviteRetry, INVITE_SEND_DEADLINE_MS, INVITE_SEND_RETRY_DELAYS_MS } from
  '../../src/services/identity/cm-invite-delivery';
import { sendTransactionalEmail } from '../../src/services/scw-tem-client';

describe('N18 delivery schedule', () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const far = now + 72 * 3_600_000;

  it('pins the 20-second send deadline and the 1, 5, 30 and 120 minute delays', () => {
    expect(INVITE_SEND_DEADLINE_MS).toBe(20_000);
    expect(INVITE_SEND_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000]);
  });

  it('retries the first four failures on schedule', () => {
    expect(computeInviteRetry(now, far, 1)).toEqual({ retryAtMs: now + 60_000 });
    expect(computeInviteRetry(now, far, 2)).toEqual({ retryAtMs: now + 300_000 });
    expect(computeInviteRetry(now, far, 3)).toEqual({ retryAtMs: now + 1_800_000 });
    expect(computeInviteRetry(now, far, 4)).toEqual({ retryAtMs: now + 7_200_000 });
  });

  it('stops at the fifth failure and when the retry would fall at or past expiry', () => {
    expect(computeInviteRetry(now, far, 5)).toEqual({ stop: 'failed' });
    expect(computeInviteRetry(now, now + 30_000, 1)).toEqual({ stop: 'failed' });
    expect(computeInviteRetry(now, now + 60_000, 1)).toEqual({ stop: 'failed' });
    expect(computeInviteRetry(now, now + 61_000, 1)).toEqual({ retryAtMs: now + 60_000 });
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
