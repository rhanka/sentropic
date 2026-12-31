import { expect, it, vi } from 'vitest';

it('reuses one encoder for repeated UTF-8 byte counts', async () => {
  const Encoder = globalThis.TextEncoder;
  const constructed = vi.fn();
  vi.stubGlobal('TextEncoder', class extends Encoder {
    constructor() {
      super();
      constructed();
    }
  });
  try {
    const { bytes } = await import('../src/exchange/validation.js');
    expect(bytes('garden')).toBe(6);
    expect(bytes('🌱')).toBe(4);
    expect(constructed).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
