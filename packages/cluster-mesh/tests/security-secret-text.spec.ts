import { describe, expect, it } from 'vitest';
import { maskSecretText, matchSecretRule } from '../src/shared/secret-text.js';

const MIB = 1024 * 1024;
const filled = (start: string, part: string, size: number): string => start + part.repeat(Math.ceil(size / part.length));
const a = (count: number): string => 'a'.repeat(count);

describe('secret patterns on a long text', () => {
  // Start, repeated part, rule found.
  it.each([
    ['', '-----BEGIN ', null],
    ['-----BEGIN ', 'PRIVATE KEY ', null],
    ['', 'AKIA ', null],
    ['', 'ghp_ ', null],
    ['ghp_', 'a', 'secret:github-token'],
    ['', 'sk-. ', null],
    ['sk-', 'a', 'secret:api-sk-token'],
    ['', 'xoxb-a_', null],
    ['', 'sk_live_ ', null],
    ['npm_', 'a', 'secret:vendor-token'],
    ['', 'SG.', null],
    ['SG.', 'a', null],
    ['', 'SKa ', null],
    ['', 'https://hooks.slack.com/services/ ', null],
    ['', 'https://a', null],
    ['', 'eyJ-', null],
    ['eyJ', 'a', null],
    [`eyJ${a(10)}.`, 'eyJ-', null],
    ['', 'secret_key = ', null],
    ['secret_key', ' ', null],
    ['secret_key=', 'a', 'secret:credential-assignment'],
  ])('reads "%s", then "%s" again and again, in under a second', (start, part, rule) => {
    // The short text comes first: a rule that reads the same run many times already fails there.
    for (const size of [MIB / 8, 4 * MIB]) {
      const text = filled(start, part, size);
      const before = performance.now();
      expect(matchSecretRule(text)).toBe(rule);
      expect(performance.now() - before).toBeLessThan(1000);
    }
  });

  it('reads one run of 8 MiB', () => {
    for (const start of ['SG.', 'eyJ']) expect(matchSecretRule(filled(start, 'a', 8 * MIB))).toBeNull();
  });
});

describe('secret patterns', () => {
  const token = `eyJ${a(10)}.eyJ${a(10)}.${a(10)}`;

  it.each([
    [token, '[masked]'],
    [`id=session-${token}.`, 'id=session-[masked].'],
    [`x-eyJ-${token} ${token}`, 'x-[masked] [masked]'],
    [`${token}--`, '[masked]--'],
  ])('masks only the signed token in %s', (text, masked) => {
    expect(matchSecretRule(text)).toBe('secret:jwt-bearer');
    expect(maskSecretText(text).text).toBe(masked);
  });

  it.each([`x${token}`, `eyJ${a(9)}.eyJ${a(10)}.${a(10)}`, `eyJ${a(10)}.eyJ${a(10)}.${a(9)}`])('finds no signed token in %s', (text) => {
    expect(matchSecretRule(text)).toBeNull();
  });
});
