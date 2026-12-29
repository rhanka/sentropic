import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createPublicChecks, defaultProtection } from '../server/v1/public-checks.ts';

const artifactId = 'c0000000-0000-4000-8000-000000000001';
const bytes = Buffer.from('<p>text</p>');
const digest = createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.stringify({ schemaVersion: 'artifacts/v1', artifactId, files: [{ path: 'index.html', mimeType: 'text/html', digest: `sha256:${digest}`, size: bytes.length }] });

/** The real checks over a table in memory. A version is named after its owner: `B1` belongs to `B`. */
function fixture({ maxSeconds = 10 } = {}) {
  type Row = { verdict: string | null; reasons: unknown; tries: number };
  const rows = new Map<string, Row>();
  const state = { read: [] as string[], shown: 0, gate: undefined as Promise<void> | undefined };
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
  const checks = createPublicChecks({ pool: { query, connect: async () => ({ query, release() {} }) } as never, storageScopeId: 'pages-preprod', log: () => {},
    protection: { ...defaultProtection, check: { ...defaultProtection.check, maxSeconds } }, content: {
      publication: { getRelease: async (releaseId: string) => {
        state.read.push(releaseId);
        await (state.gate ?? new Promise(setImmediate));
        return { releaseId, artifactId, manifest };
      } },
      blobs: { async openBlobBody(key: string) {
        assert.equal(key, `artifacts/pages-preprod/blobs/sha256/${digest}`);
        return { byteLength: bytes.length, stream: (async function* () { yield bytes; })(), cancel: async () => {} };
      } } } as never });
  return { rows, state, checks, check: (releaseId: string) => checks.check({ artifactId, releaseId, ownerId: releaseId[0] }) };
}

test('two accounts that ask 50 checks each do not hold the others back', async () => {
  const { state, check } = fixture();
  const many = ['A', 'C'].flatMap((owner) => Array.from({ length: 50 }, (_, i) => check(owner + i)));
  assert.deepEqual(await check('B0'), { verdict: 'ok', reasons: [] });
  assert.ok(state.read.indexOf('B0') <= 4, state.read.join());
  assert.equal((await Promise.all(many)).filter(Boolean).length, 4, 'the others are left to the timer');
});

test('a version is read once, and its verdict is kept', async () => {
  const { state, check } = fixture();
  const answers = await Promise.all([check('A0'), check('A0'), check('A0')]);
  assert.deepEqual(answers, Array(3).fill({ verdict: 'ok', reasons: [] }));
  await check('A0');
  assert.deepEqual([state.read, state.shown], [['A0'], 1]);
});

test('the answer comes after the limit of time at the latest, and the check goes on', async () => {
  const { rows, state, checks, check } = fixture({ maxSeconds: 0.02 });
  let open = () => {};
  state.gate = new Promise((resolve) => { open = resolve; });
  assert.equal(await check('A0'), undefined);
  assert.equal(rows.get('A0')!.verdict, null);
  open();
  for (let i = 0; i < 100 && !rows.get('A0')!.verdict; i += 1) await new Promise(setImmediate);
  assert.equal(rows.get('A0')!.verdict, 'ok');
  await checks.stop();
  assert.equal(await check('A1'), undefined, 'nothing starts after the end');
});
