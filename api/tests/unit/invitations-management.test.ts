import { describe, expect, it } from 'vitest';
import { deliveryOfOutboxState, managementStatusOf, reserveInviteQuota } from '../../src/services/identity/cm-invite-store';

describe('A11 management status and quota decisions', () => {
  it('reads stored states and derives expiry', () => {
    expect(managementStatusOf('queued', 1_000, 500)).toBe('queued');
    expect(managementStatusOf('held', 1_000, 2_000)).toBe('expired');
    expect(managementStatusOf('granted', 1_000, 2_000)).toBe('granted');
    expect(managementStatusOf('committing', 1_000, 500)).toBe('committing');
    expect(deliveryOfOutboxState(null)).toBe('queued');
    expect(deliveryOfOutboxState('pending')).toBe('queued');
    expect(deliveryOfOutboxState('sent')).toBe('sent');
    expect(deliveryOfOutboxState('cancelled')).toBe('cancelled');
  });

  it('reserves quota units and resets on a new window', async () => {
    let row: { window_start: string; count: number } | null = null;
    const query = async (text: string, values: unknown[]) => {
      if (text.startsWith('SELECT')) return { rows: row ? [row] : [] };
      if (text.startsWith('INSERT')) {
        row = { window_start: values[1] as string, count: 1 };
        return { rows: [] };
      }
      if (text.includes('count = count + 1')) {
        row = { window_start: row!.window_start, count: row!.count + 1 };
        return { rows: [] };
      }
      row = { window_start: values[1] as string, count: 1 };
      return { rows: [] };
    };
    await reserveInviteQuota(query, 'scope', 1_000, 2_000, 2, 1_500);
    await reserveInviteQuota(query, 'scope', 1_000, 2_000, 2, 1_600);
    await expect(reserveInviteQuota(query, 'scope', 1_000, 2_000, 2, 1_700)).rejects.toMatchObject({ status: 429 });
    await reserveInviteQuota(query, 'scope', 2_000, 3_000, 2, 2_100);
    expect(row?.count).toBe(1);
  });
});
