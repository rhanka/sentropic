import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import pg from 'pg';
import { createSiteStore, type FetchFn } from '../../adapters/s3.ts';
import { importV0Pages, prepareV0Import, type PagesScope } from './import.ts';
import { inventoryV0Pages } from './inventory.ts';

export const SOURCE_ATTEMPT_TIMEOUT_MS = 30_000;

/** Bound each source S3 attempt so stalled reads fail into retry instead of holding DB advisory locks. */
export function createSourceFetch(
  fetchFn: FetchFn = fetch,
  timeoutMs = SOURCE_ATTEMPT_TIMEOUT_MS,
): FetchFn {
  return (input, init) => {
    const attemptTimeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, attemptTimeout]) : attemptTimeout;
    return fetchFn(input, { ...init, signal });
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function storage(tier: 'PAGES_V0_S3' | 'PAGES_V1_S3') {
  return {
    endpoint: required(`${tier}_ENDPOINT`),
    region: required(`${tier}_REGION`),
    bucket: required(`${tier}_BUCKET`),
    accessKey: required(`${tier}_ACCESS_KEY`),
    secretKey: required(`${tier}_SECRET_KEY`),
  };
}

function storageScope(): PagesScope {
  const scope = required('PAGES_V1_STORAGE_SCOPE');
  if (scope !== 'pages-preprod' && scope !== 'pages-prod') throw new Error('Invalid PAGES_V1_STORAGE_SCOPE');
  return scope;
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || !['inventory', 'prepare', '--dry-run', 'apply'].includes(mode)) {
    throw new Error('Expected inventory, prepare, --dry-run or apply');
  }
  const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const sourceFetch = createSourceFetch();
  if (mode === 'inventory') {
    const prefix = required('PAGES_V0_SOURCE_PREFIX');
    output(await inventoryV0Pages(createSiteStore({ ...storage('PAGES_V0_S3'), prefix, fetchFn: sourceFetch }), prefix));
    return;
  }
  const pool = new pg.Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5000 });
  try {
    if (mode === 'prepare') {
      await prepareV0Import(pool);
      return;
    }
    const scope = storageScope();
    const prefix = required('PAGES_V0_SOURCE_PREFIX');
    const source = createSiteStore({ ...storage('PAGES_V0_S3'), prefix, fetchFn: sourceFetch });
    const manifest: unknown = JSON.parse(readFileSync(0, 'utf8'));
    const proofFile = process.env.PAGES_V0_EVIDENCE;
    const history: unknown = proofFile ? JSON.parse(readFileSync(proofFile, 'utf8')) : undefined;
    const options = { pool, scope, source, prefix, manifest, history };
    if (mode === '--dry-run') {
      output(await importV0Pages({ ...options, dryRun: true }));
      return;
    }
    const { bucket, endpoint, region, accessKey, secretKey } = storage('PAGES_V1_S3');
    const client = new S3Client({ endpoint, region, forcePathStyle: true,
      requestHandler: { connectionTimeout: 3000, requestTimeout: 10000, throwOnRequestTimeout: true },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
    });
    try {
      output(await importV0Pages({ ...options, dryRun: false, blobs: createS3BlobStore({ client, bucket }) }));
    } finally {
      client.destroy();
    }
  } finally {
    await pool.end();
  }
}

const isMain = (): boolean => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
