import { describe, expect, it } from 'vitest';
import { availableChains } from '../src/comments/listing-page.js';
import { PgReadBatch } from '../src/storage/postgres/read-batch.js';
import { pgJsonBytes, pgMapKey } from '../src/storage/postgres/roots.js';
import { decodePgText } from '../src/storage/postgres/codec.js';
import { commentsHost } from './storage/comments-host.js';
import { baselineSql } from './storage/comments-coverage-probe.js';
import { pgEnabled } from './storage/pg-driver.js';

describe.skipIf(!pgEnabled)('listing coverage graph', () => {
  it('keeps depth and cycles per chain and checks barriers and disposal at the current root', async () => {
    const { fixture } = await commentsHost();
    try {
      await fixture.tx.run(false, async (session) => {
        const { layout } = fixture.options;
        const write = async (root: string | null, entries: readonly (readonly [string, Buffer])[]) => {
          const result = await session.execute({
            text: `WITH RECURSIVE root_at(pos, root) AS (
              SELECT 0::bigint, $1::bigint
              UNION ALL
              SELECT n.pos, "${fixture.name}".map_put(root_at.root, n.key, n.value)
              FROM root_at JOIN unnest($2::text[], $3::bytea[]) WITH ORDINALITY n(key, value, pos)
              ON n.pos = root_at.pos + 1
            ) SELECT root::text FROM root_at ORDER BY pos DESC LIMIT 1`,
            values: [root, entries.map(([key]) => key), entries.map(([, value]) => value)],
          });
          return decodePgText(result.rows[0]?.root);
        };
        const parents = (node: string, ...ids: unknown[]) =>
          [pgMapKey('parents', node), pgJsonBytes(ids)] as const;
        const textified = ['numeric-parent', 'boolean-parent', 'object-parent', 'array-parent'];
        const retained = await write(null, [
          ...Array.from({ length: 128 }, (_, i) => parents(`n${i + 1}`, `n${i}`)),
          parents('cycle-a', 'cycle-b'), parents('cycle-b', 'cycle-a'),
          parents('ambiguous', 'n0', 'free'), parents('null-parent', null),
          parents('barrier-child', 'barrier-parent'), parents('disposed-child', 'disposed-parent'),
          parents('numeric-parent', 42), parents('boolean-parent', true),
          parents('object-parent', { a: 1, b: 2 }), parents('array-parent', ['ancestor', 2]),
        ]);
        const chains = ['n128', 'n127', 'n5', 'n5', 'cycle-a', 'ambiguous', 'null-parent',
          'barrier-child', 'disposed-child', 'free', ...textified];
        const prePrCoverage = async (root: string | null) => {
          // Listing rows supply unique chain IDs. The legacy GROUP BY counts
          // duplicate seeds as repeated visits, so compare the same distinct IDs.
          const { rows } = await session.execute({
            text: baselineSql(`"${fixture.name}"`), values: [root, [...new Set(chains)]],
          });
          return new Set(rows.map(({ chain }) => decodePgText(chain)));
        };
        const batch = new PgReadBatch(session);
        const expected = await prePrCoverage(retained);
        expect(expected).toEqual(new Set(['n127', 'n5', 'barrier-child', 'disposed-child', 'free', ...textified]));
        expect(await availableChains({ layout, session: batch, currentRoot: retained }, chains))
          .toEqual(expected);
        expect(await availableChains({ layout, session, currentRoot: retained }, chains))
          .toEqual(expected);
        const current = await write(retained, [
          [pgMapKey('barrier', 'barrier-parent'), pgJsonBytes(true)],
          [pgMapKey('disposed', 'disposed-parent'), pgJsonBytes(true)],
          [pgMapKey('barrier', '{"a": 1, "b": 2}'), pgJsonBytes(true)],
          parents('["ancestor", 2]', 'array-parent'),
        ]);
        const currentExpected = await prePrCoverage(current);
        expect(currentExpected).toEqual(new Set(['n127', 'n5', 'free', 'numeric-parent', 'boolean-parent']));
        // The IDs still describe rows from the retained snapshot.
        expect(await availableChains({ layout, session: batch, currentRoot: current }, chains))
          .toEqual(currentExpected);
        expect(await availableChains({ layout, session, currentRoot: current }, chains))
          .toEqual(currentExpected);
      });
    } finally {
      await fixture.close();
    }
  });
});
