import { expect, it } from 'vitest';
import { executeOrderedPgRead, PgReadBatch } from '../src/storage/postgres/read-batch.js';

it('orders each UNION arm by its projected key without depending on input order', async () => {
  const batch = new PgReadBatch({
    async execute({ text, values }) {
      expect(text.match(/row_number\(\) OVER \(ORDER BY rank::bigint\)/g)).toHaveLength(2);
      expect(text).toContain('ORDER BY batch_slot, batch_position');
      expect(values).toEqual([['10', '9'], ['2', '1']]);
      return { rows: [
        { batch_slot: 0, batch_position: '1', rank: '9' },
        { batch_slot: 0, batch_position: '2', rank: '10' },
        { batch_slot: 1, batch_position: '1', rank: '1' },
        { batch_slot: 1, batch_position: '2', rank: '2' },
      ] };
    },
  });
  const read = (ranks: readonly string[]) => executeOrderedPgRead(batch, 'rank::bigint', {
    text: 'SELECT unnest($1::text[]) AS rank', values: [ranks],
  });
  await expect(Promise.all([read(['10', '9']), read(['2', '1'])])).resolves.toEqual([
    { rows: [{ rank: '9' }, { rank: '10' }] },
    { rows: [{ rank: '1' }, { rank: '2' }] },
  ]);
  await batch.close();
});

it('waits for a queued child read to fail even after its caller abandons it', async () => {
  const failure = new Error('failed statement');
  const batch = new PgReadBatch({ execute: async () => { throw failure; } });
  const statement = { text: 'SELECT $1::text', values: ['child'] };
  const abandoned = batch.execute(statement).catch((error: unknown) => error);

  await expect(batch.close()).rejects.toBe(failure);
  await expect(abandoned).resolves.toBe(failure);
  await expect(batch.execute(statement)).rejects.toThrow('installed read batch is closed');
});
