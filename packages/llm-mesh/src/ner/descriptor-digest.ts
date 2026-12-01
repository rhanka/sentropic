// S01a NER descriptor digest (neutral, local only). sha256 hex over the
// canonical (sorted-keys) JSON form of one inventory descriptor.
import { createHash } from 'node:crypto';

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',');
    return `{${body}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Non-finite digest input.');
  }
  return JSON.stringify(value) ?? 'null';
};

export const digestNerDescriptor = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
