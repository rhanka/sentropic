import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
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

test('rejects a ceiling that is not a positive finite number of MB', () => {
  for (const value of ['200MB', '', '0', '-5', 'Infinity', 'NaN']) {
    assert.throws(() => parseArgs(['--image', 'api=r/api:1', '--max-mb', value]), /max-mb/);
    assert.throws(() => parseArgs(['--image', 'api=r/api:1', '--budget', `api=${value}`]), /budget/);
  }
});

test('rejects a budget for a role no --image declared', () => {
  assert.throws(() => parseArgs(['--image', 'api=r/api:1', '--budget', 'api_dev=200']), /Unknown budget role: api_dev/);
  assert.throws(() => parseArgs(['--image', 'api=r/api:1', '--budget', 'ui=200']), /Unknown budget role: ui/);
});

test('fails closed when a ceiling covers a built tag with no selected metric', () => {
  const built = [{ role: 'api', ref: 'r/api:1', status: 'built', unpacked: 10 }];
  assert.deepEqual(evaluate(built, { metric: 'compressed' }), [], 'no ceiling declared means nothing to fail');
  assert.throws(() => evaluate(built, { budgets: new Map([['api', 250]]), metric: 'compressed' }), /has no compressed size/);
  assert.throws(() => evaluate(built, { maxMb: 300, metric: 'compressed' }), /has no compressed size/);
});

// The Docker calls are faked on PATH, as `image-receipt.test.mjs` does, so the
// fail-closed contract of the report is proven without a Docker daemon.
const CLI = resolve('scripts/ci/image-report.mjs');
const fakeDocker = `#!${process.execPath}
const args = process.argv.slice(2);
const fail = (message, code) => { process.stderr.write(message + '\\n'); process.exitCode = code; };
if (args[0] === 'image') {
  if (process.env.FAKE_INSPECT_ERROR) fail(process.env.FAKE_INSPECT_ERROR, 1);
  else process.stdout.write(String(process.env.FAKE_SIZE ?? '') + '\\n');
} else if (args[0] === 'manifest') fail('no such manifest in the fake registry', 1);
else if (args[0] === 'save') {
  if (process.env.FAKE_SAVE_ERROR) fail(process.env.FAKE_SAVE_ERROR, 7);
  else process.stdout.write('x'.repeat(Number(process.env.FAKE_SAVE_BYTES ?? 0)));
} else fail('unexpected docker call: ' + args.join(' '), 9);
`;

const runReport = (args, env = {}) => {
  const bin = mkdtempSync(join(tmpdir(), 'image-report-bin-'));
  try {
    writeFileSync(join(bin, 'docker'), fakeDocker, { mode: 0o755 });
    return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
  } finally { rmSync(bin, { recursive: true, force: true }); }
};

test('treats only a missing image as not built and fails on any other docker error', () => {
  const missing = runReport(['--image', 'api=r/api:1', '--json'], { FAKE_INSPECT_ERROR: 'Error: No such image: r/api:1' });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).rows[0].status, 'not built');
  const daemon = runReport(['--image', 'api=r/api:1', '--json'],
    { FAKE_INSPECT_ERROR: 'Cannot connect to the Docker daemon at unix:///run/kiri/docker.sock. Is the docker daemon running?' });
  assert.notEqual(daemon.status, 0, 'a daemon error must never pass as not built');
  assert.match(daemon.stderr, /Cannot connect to the Docker daemon/);
  const empty = runReport(['--image', 'api=r/api:1', '--json'], { FAKE_SIZE: '' });
  assert.notEqual(empty.status, 0, 'an empty .Size must never pass as 0 bytes');
  assert.match(empty.stderr, /Unexpected docker image size/);
});

test('fails when docker save cannot be read, and counts the gzip stream otherwise', () => {
  const failed = runReport(['--image', 'api=r/api:1', '--budget', 'api=1', '--json'],
    { FAKE_SIZE: '2048', FAKE_SAVE_ERROR: 'Error response from daemon: save worker crashed' });
  assert.notEqual(failed.status, 0, 'a failed docker save must never report a compressed size');
  assert.match(failed.stderr, /docker save r\/api:1/);
  const payload = 'x'.repeat(4096);
  const ok = runReport(['--image', 'api=r/api:1', '--json'], { FAKE_SIZE: '2048', FAKE_SAVE_BYTES: '4096' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).rows[0].compressed, gzipSync(payload, { level: 1 }).length);
  const empty = runReport(['--image', 'api=r/api:1', '--json'], { FAKE_SIZE: '2048', FAKE_SAVE_BYTES: '0' });
  assert.notEqual(empty.status, 0, 'an empty save must never count as an archive');
  assert.match(empty.stderr, /produced no bytes/);
});

test('prints the declared budgets in the footer even without --max-mb', () => {
  const run = runReport(['--image', 'api=r/api:1', '--budget', 'api=1024'], { FAKE_SIZE: '2048', FAKE_SAVE_BYTES: '4096' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /ceiling: .*api 1024 MB/);
  assert.doesNotMatch(run.stdout, /ceiling: none/);
});
