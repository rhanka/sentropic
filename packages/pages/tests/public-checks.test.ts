import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createPublicChecks } from '../server/v1/public-checks.ts';

const artifactId = 'c0000000-0000-4000-8000-000000000001';
const bytes = Buffer.from('<p>text</p>');
const digest = createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.stringify({ schemaVersion: 'artifacts/v1', artifactId, files: [{ path: 'index.html', mimeType: 'text/html', digest: `sha256:${digest}`, size: bytes.length }] });

/** The real checks over a table in memory. A version is named after its owner: `B1` belongs to `B`. */
function fixture() {
  type Row = { verdict: string | null; reasons: unknown; tries: number };
  const rows = new Map<string, Row>();
  const state = { read: [] as string[], shown: 0 };
  const query = async (sql: string, params: unknown[] = []) => {
    const id = params[0] as string;
    const row = rows.get(id);
    let found: unknown[] = [];
    if (sql.startsWith('SELECT verdict')) found = row?.verdict ? [row] : [];
    if (sql.startsWith('INSERT INTO pages_app.public_checks')) {
      rows.set(id, { verdict: null, reasons: [], ...row, tries: (row?.tries ?? 0) + 1 });
      found = [rows.get(id)];
    }
    if (sql.includes('SET verdict')) Object.assign(row!, { verdict: params[1], reasons: JSON.parse(params[2] as string), tries: 0 });
    if (sql.includes('SET release_id')) state.shown += 1;
    return { rows: found, rowCount: found.length };
  };
  const checks = createPublicChecks({ pool: { query, connect: async () => ({ query, release() {} }) } as never, storageScopeId: 'pages-preprod', content: {
      publication: { getRelease: async (releaseId: string) => {
        state.read.push(releaseId);
        await new Promise(setImmediate);
        return { releaseId, artifactId, manifest };
      } },
      blobs: { async openBlobBody(key: string) {
        assert.equal(key, `artifacts/pages-preprod/blobs/sha256/${digest}`);
        return { byteLength: bytes.length, stream: (async function* () { yield bytes; })(), cancel: async () => {} };
      } } } as never });
  return { rows, state, checks, check: (releaseId: string) => checks.check({ artifactId, releaseId, ownerId: releaseId[0] }) };
}

test('a version is read once, and its verdict is kept', async () => {
  const { state, check } = fixture();
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await check('A0'), { verdict: 'ok', reasons: [] });
  assert.deepEqual([state.read, state.shown], [['A0'], 1]);
});
