import { expect, it } from 'vitest';
import { PgReadBatch } from '../src/storage/postgres/read-batch.js';

it('waits for a queued child read to fail even after its caller abandons it', async () => {
  const failure = new Error('failed statement');
  const batch = new PgReadBatch({ execute: async () => { throw failure; } });
  const statement = { text: 'SELECT $1::text', values: ['child'] };
  const abandoned = batch.execute(statement).catch((error: unknown) => error);

  await expect(batch.close()).rejects.toBe(failure);
  await expect(abandoned).resolves.toBe(failure);
  await expect(batch.execute(statement)).rejects.toThrow('installed read batch is closed');
});
