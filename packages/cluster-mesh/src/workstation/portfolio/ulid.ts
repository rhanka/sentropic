import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A stable ULID-shaped identifier from a keyed digest. */
export function digestUlid(digest: Buffer): string {
  return Array.from(digest.subarray(0, 26), (byte, index) => ALPHABET[byte % (index === 0 ? 8 : 32)]).join('');
}

/** 10 characters of time, then 16 random ones. */
export function createUlid(now = Date.now()): string {
  let time = '';
  for (let rest = now; time.length < 10; rest = Math.floor(rest / 32)) time = ALPHABET[rest % 32]! + time;
  return time + Array.from(randomBytes(16), byte => ALPHABET[byte % 32]!).join('');
}
