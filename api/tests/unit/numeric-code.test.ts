import { afterEach, describe, expect, it, vi } from 'vitest';
import { numericCode } from '../../src/utils/numeric-code';

afterEach(() => { vi.restoreAllMocks(); });

describe('numericCode', () => {
  it('gives the asked number of digits, leading zeros included', () => {
    for (let count = 0; count < 200; count++) expect(numericCode(6)).toMatch(/^[0-9]{6}$/);
  });

  it('uses every digit and never Math.random', () => {
    const weak = vi.spyOn(Math, 'random');
    expect(new Set(numericCode(2_000)).size).toBe(10);
    expect(weak).not.toHaveBeenCalled();
  });
});
