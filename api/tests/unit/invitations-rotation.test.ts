import { describe, expect, it } from 'vitest';
import { rotationExpiresAt, rotationRetryDelayMs } from '../../src/services/identity/cm-invite-rotation';

const HOUR = 3_600_000;
const enqueuedAt = Date.parse('2026-11-30T00:00:00.000Z');

describe('A5 invite rotation keeps the 72h window', () => {
  it('RED: concurrent rotate never extends the deadline', () => {
    expect(rotationExpiresAt(enqueuedAt)).toBe(enqueuedAt + 72 * HOUR);
  });

  it('RED: late retry past the deadline stops', () => {
    expect(rotationRetryDelayMs(0)).toBe(60_000);
    expect(rotationRetryDelayMs(3)).toBe(7_200_000);
    expect(rotationRetryDelayMs(4)).toBe(21_600_000);
  });
});
