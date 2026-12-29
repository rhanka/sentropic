import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: undefined } }));

import { checkCmMailQuota, type CmMailQuotaQuery } from '../../../src/services/identity/cm-mail-quota';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const at = (minutesAgo: number) => NOW - minutesAgo * 60_000;

interface SeedRow { kind: string; email: string; state: string; createdAtMs: number }

const fakeQuery = (seed: readonly SeedRow[], seen: string[][] = []): CmMailQuotaQuery => async (text, values) => {
  seen.push([...values]);
  const limit = Number(/LIMIT (\d+)/.exec(text)![1]);
  const rows = seed
    .filter(row => row.email === values[0] && row.createdAtMs >= Date.parse(values[1]!))
    .filter(row => !text.includes("state = 'pending'") || row.state === 'pending')
    .sort((left, right) => right.createdAtMs - left.createdAtMs)
    .slice(0, limit);
  return { rows: rows.map(row => ({ created_at: new Date(row.createdAtMs).toISOString() })) };
};

const seed = (overrides: Partial<SeedRow> = {}): SeedRow => ({
  kind: 'email_code', email: 'person@example.com', state: 'pending', createdAtMs: at(20), ...overrides,
});

describe('CM mail quota', () => {
  it('refuses the 4th mail in 10 minutes across both kinds, with the exact wait', async () => {
    const rows = [
      seed({ kind: 'email_code', state: 'consumed', createdAtMs: at(2) }),
      seed({ kind: 'magic_link', state: 'consumed', createdAtMs: at(3) }),
      seed({ kind: 'email_code', state: 'consumed', createdAtMs: at(4) }),
    ];
    await expect(checkCmMailQuota(fakeQuery(rows), 'person@example.com', NOW))
      .resolves.toEqual({ allowed: false, retryAfterSeconds: 360 });
  });

  it('refuses the 11th unanswered mail in 24 hours, with the exact wait', async () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      seed({ createdAtMs: at(60 * (index + 1)) }));
    await expect(checkCmMailQuota(fakeQuery(rows), 'person@example.com', NOW))
      .resolves.toEqual({ allowed: false, retryAfterSeconds: 14 * 3600 });
  });
});
