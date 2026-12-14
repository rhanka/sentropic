import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, formatBytes, layerBytes, parseArgs, render } from './image-report.mjs';

// Fixture-only coverage of the `make image-report` contract (STUDY.md L1): the
// operator must be able to read a size per tag, see an undeclared tag as
// `not built`, and fail on a ceiling — without a Docker daemon in the test.
const rows = [
  { role: 'api', ref: 'ghcr.io/rhanka/sentropic-api:abc1234', status: 'built', unpacked: 1_650_000_000, compressed: 171_000_000 },
  { role: 'ui', ref: 'ghcr.io/rhanka/sentropic-ui:def5678', status: 'built', unpacked: 103_000_000, compressed: 40_000_000 },
  { role: 'ui-dev', ref: 'ghcr.io/rhanka/sentropic-ui:dev-def5678', status: 'not built' },
];

test('prints decimal MB, the unit used for registry and node measurements', () => {
  assert.equal(formatBytes(171_000_000), '171.0 MB');
  assert.equal(formatBytes(1_650_000_000), '1.65 GB');
  assert.equal(formatBytes(950_000), '950.0 kB');
  assert.throws(() => formatBytes(-1), /Invalid byte count/);
});

test('reads a compressed total from a single manifest only, never from a platform index', () => {
  assert.equal(layerBytes({ layers: [{ size: 10 }, { size: 32 }] }), 42);
  assert.equal(layerBytes({ manifests: [{ digest: 'sha256:00', platform: { architecture: 'amd64' } }] }), null);
  assert.equal(layerBytes({}), null);
});

test('fails only above a declared ceiling, on the selected metric, for built tags', () => {
  assert.deepEqual(evaluate(rows), [], 'no ceiling declared means no failure');
  assert.deepEqual(evaluate(rows, { maxMb: 2000 }), []);
  assert.deepEqual(evaluate(rows, { budgets: new Map([['api', 250]]) }).map(({ role }) => role), ['api']);
  assert.deepEqual(evaluate(rows, { budgets: new Map([['api', 250]]), metric: 'compressed' }), []);
  assert.deepEqual(evaluate(rows, { maxMb: 100, metric: 'compressed' }).map(({ role }) => role), ['api']);
  assert.deepEqual(evaluate(rows, { maxMb: 100 }).map(({ role }) => role), ['api', 'ui']);
});

test('renders an absent tag as not built and never invents a size for it', () => {
  const text = render([
    { role: 'api', ref: 'ghcr.io/rhanka/sentropic-api:abc1234', status: 'built', unpacked: 1_650_000_000, compressed: 171_000_000, compressedSource: 'registry' },
    { role: 'ui-dev', ref: 'ghcr.io/rhanka/sentropic-ui:dev-def5678', status: 'not built' },
  ]);
  assert.match(text, /api\s+ghcr\.io\/rhanka\/sentropic-api:abc1234\s+1\.65 GB\s+171\.0 MB\s+registry/);
  assert.match(text, /ui-dev\s+ghcr\.io\/rhanka\/sentropic-ui:dev-def5678\s+not built\s+n\/a/);
});

test('parses the Makefile contract and rejects anonymous or unknown input', () => {
  const parsed = parseArgs(['--image', 'api=r/api:1', '--image', 'ui=r/ui:1', '--budget', 'api=250',
    '--max-mb', '300', '--metric', 'compressed', '--no-compressed']);
  assert.deepEqual(parsed.images, [{ role: 'api', ref: 'r/api:1' }, { role: 'ui', ref: 'r/ui:1' }]);
  assert.equal(parsed.budgets.get('api'), 250);
  assert.equal(parsed.maxMb, 300);
  assert.equal(parsed.metric, 'compressed');
  assert.equal(parsed.compressed, false);
  assert.throws(() => parseArgs([]), /At least one --image/);
  assert.throws(() => parseArgs(['--image', 'api=r/api:1', '--metric', 'guess']), /Unsupported metric/);
  assert.throws(() => parseArgs(['--image', 'api=r/api:1', '--nope']), /Unknown argument/);
});
