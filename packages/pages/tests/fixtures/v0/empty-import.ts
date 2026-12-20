import type { Pool } from 'pg';
import { importV0Pages, prepareV0Import } from '../../../server/v1/import-v0/import.ts';
import { inventoryV0Pages } from '../../../server/v1/import-v0/inventory.ts';
import { FakeS3Store } from './s3.ts';

export async function importEmptyPreprod(pool: Pool) {
  const source = new FakeS3Store();
  const prefix = 'preprod';
  await prepareV0Import(pool);
  const manifest = await inventoryV0Pages(source, prefix);
  const result = await importV0Pages({
    pool, scope: 'pages-preprod', source, prefix, manifest, dryRun: false,
    blobs: { getBlob: async () => undefined, putBlob: async () => { throw new Error('Unexpected blob in empty import'); } },
  });
  if (!('completion' in result)) throw new Error('Expected a completed apply');
  return {
    PAGES_V0_IMPORT_DIGEST: result.completion.manifestDigest,
    PAGES_V0_IMPORT_COMPLETION_ID: result.completion.completionId,
  };
}
