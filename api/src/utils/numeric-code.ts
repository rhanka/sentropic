import { randomInt } from 'node:crypto';

/** Decimal digits from the system random source, for codes sent by email. */
export const numericCode = (length: number): string =>
  Array.from({ length }, () => randomInt(10).toString()).join('');
