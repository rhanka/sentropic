import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Executable form of the RC1 relocation proof, ported from the Pages M1 guard
// (packages/pages/tests/relocation-equivalence.test.ts).
// `equivalence.json` pins the SHA-256 of every file relocated verbatim from
// sentropic-apps b0a2fcc plus the files added after the relocation. A content
// change, an addition or a removal under the walked roots fails here, so the
// proof cannot rot silently: it must be re-authored on purpose.
type Baseline = {
  source: { repository: string; commit: string; prefix: string };
  roots: string[];
  topLevel: string[];
  addedAfterRelocation: string[];
  files: Record<string, string>;
};

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = readFileSync(join(root, 'equivalence.json'), 'utf8');
const baseline = JSON.parse(manifest) as Baseline;

function walk(directory: string, prefix = ''): string[] {
  const found: string[] = [];
  assert.ok(lstatSync(join(directory, prefix)).isDirectory(), `${prefix}: expected a directory`);
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    // RC1 review F3: no directory is skipped, whatever its name. The package
    // only ever has top-level install and build outputs, outside the walked
    // roots, so a nested `node_modules` or `dist` is drift and must fail closed
    // here instead of disappearing from the equivalence proof.
    if (entry.isDirectory()) {
      found.push(...walk(directory, relative));
    } else {
      assert.ok(entry.isFile(), `${relative}: expected a regular file or directory`);
      found.push(relative);
    }
  }
  return found;
}

function digest(path: string) {
  return createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
}

function validatePaths(paths: string[]) {
  for (const path of paths) {
    assert.doesNotMatch(path, /(^[A-Za-z]:|[\\\x00])/, `${path} must be package-relative`);
    assert.ok(path.split('/').every((part) => part && part !== '.' && part !== '..'),
      `${path} must be a canonical package-relative path`);
  }
  assert.equal(new Set(paths).size, paths.length, 'manifest paths must be unique');
}

// RC1 review F2: the provenance is verified, not merely interpolated into an
// error message. Kept as a function so the rejection cases below prove the
// check is not vacuous.
function assertProvenance(source: Baseline['source']) {
  assert.equal(source.repository, 'rhanka/sentropic-apps',
    'the baseline repository must be the canonical owner/repository');
  assert.match(source.commit, /^[0-9a-f]{40}$/,
    'the baseline commit must be a full 40-character lowercase hex SHA');
  // N4 (round 2): shape is not provenance — the pinned digests belong to
  // exactly this commit, so any other well-formed SHA is rejected too.
  assert.equal(source.commit, 'b0a2fcc534a182ca622a661878f7ec73e8800fbb',
    'the baseline commit must be the exact relocated sentropic-apps commit');
  assert.equal(source.prefix, 'apps/remote/',
    'the baseline prefix must be the relocated apps/remote directory');
}

test('baseline names the exact sentropic-apps provenance', () => {
  assertProvenance(baseline.source);
  // N4 (round 2): provenance is the exact relocated commit, not any
  // well-formed SHA — the digests were pinned against this tree.
  assert.equal(baseline.source.commit, 'b0a2fcc534a182ca622a661878f7ec73e8800fbb');
});

test('the provenance check rejects an empty, truncated, uppercase or foreign source', () => {
  const source = baseline.source;
  assert.doesNotThrow(() => assertProvenance(source), 'the pinned provenance must be accepted');
  const rejections: Array<[string, Baseline['source']]> = [
    ['empty commit', { ...source, commit: '' }],
    ['truncated commit', { ...source, commit: 'b0a2fcc' }],
    ['uppercase commit', { ...source, commit: source.commit.toUpperCase() }],
    ['non-hex commit', { ...source, commit: 'z'.repeat(40) }],
    ['over-long commit', { ...source, commit: `${source.commit}0` }],
    ['short repository', { ...source, repository: 'sentropic-apps' }],
    ['foreign repository', { ...source, repository: 'other/sentropic-apps' }],
    ['foreign commit of the right shape', { ...source, commit: '0'.repeat(40) }],
    ['wrong prefix', { ...source, prefix: 'apps/rtc/' }],
    ['prefix without trailing slash', { ...source, prefix: 'apps/remote' }],
  ];
  for (const [label, mutated] of rejections) {
    assert.throws(() => assertProvenance(mutated), label);
  }
});

test('pinned digests are lowercase SHA-256 and the additions never overlap them', () => {
  for (const [path, pinned] of Object.entries(baseline.files)) {
    assert.match(pinned, /^[0-9a-f]{64}$/, `${path}: the digest must be a lowercase 64-character SHA-256`);
  }
  const overlap = baseline.addedAfterRelocation.filter((path) => path in baseline.files);
  assert.deepEqual(overlap, [],
    'a post-relocation addition must not also carry a pinned relocated digest');
});

test('baseline pins only in-package paths and names the post-relocation additions', () => {
  // Count keys before JSON.parse can silently replace a duplicate value. Match
  // all string tokens first so colons inside quoted values are ignored.
  const rawKeys = [...manifest.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?/g)].filter((match) => match[1]);
  assert.equal(rawKeys.length, Object.keys(baseline).length + Object.keys(baseline.source).length
    + Object.keys(baseline.files).length, 'manifest must not contain duplicate JSON keys');
  validatePaths([...Object.keys(baseline.files), ...baseline.addedAfterRelocation]);
  validatePaths([...baseline.roots, ...baseline.topLevel]);
  for (const path of [...baseline.roots, ...baseline.topLevel]) {
    assert.ok(!baseline.roots.some((entry) => path.startsWith(`${entry}/`)), `${path} overlaps a walked root`);
  }
  for (const path of baseline.addedAfterRelocation) {
    assert.ok(existsSync(join(root, path)), `${path} no longer exists`);
    assert.ok(lstatSync(join(root, path)).isFile(), `${path}: expected a regular file`);
  }
});

test('every relocated file still matches the pinned sentropic-apps digest', () => {
  const drift: string[] = [];
  for (const [path, pinned] of Object.entries(baseline.files)) {
    if (!existsSync(join(root, path))) {
      drift.push(`${path}: removed`);
      continue;
    }
    assert.ok(lstatSync(join(root, path)).isFile(), `${path}: expected a regular file`);
    const actual = digest(path);
    if (actual !== pinned) drift.push(`${path}: ${pinned} -> ${actual}`);
  }
  assert.deepEqual(drift, [], `Relocated files drifted from ${baseline.source.repository}@${baseline.source.commit}; `
    + 're-author packages/remote/equivalence.json when the divergence is intended');
});

test('no file under the walked roots is unaccounted for by the baseline', () => {
  const pinned = new Set([...Object.keys(baseline.files), ...baseline.addedAfterRelocation]);
  for (const path of baseline.topLevel) {
    assert.ok(!path.includes('/') && lstatSync(join(root, path)).isFile(), `${path}: expected a top-level regular file`);
  }
  const walked = [...baseline.roots.flatMap((entry) => walk(root, entry)), ...baseline.topLevel];
  assert.deepEqual(walked.filter((path) => !pinned.has(path)).sort(), [],
    'every relocated or added file must be listed in packages/remote/equivalence.json');
  assert.deepEqual([...pinned].filter((path) => !walked.includes(path)).sort(), [],
    'the baseline must not list files that are gone');
});

test('the relocation walk rejects symlinks both under a root and as a root', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'remote-equivalence-'));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  symlinkSync(join(root, 'src'), join(fixture, 'alias'));
  assert.throws(() => walk(fixture), /alias.*expected a regular file or directory/);
  assert.throws(() => walk(fixture, 'alias'), /alias.*expected a directory/);
});

// RC1 review F3: `walk` used to drop any directory named `node_modules` or
// `dist` at any depth, so `src/dist/x.ts` never reached the digest comparison
// and the equivalence proof silently shrank.
test('the relocation walk covers every directory, including install and build names', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'remote-equivalence-walk-'));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  const nested = [
    'src/deep/kept.ts',
    'src/dist/kept.ts',
    'src/node_modules/kept.ts',
    'tests/fixtures/node_modules/kept.ts',
  ];
  for (const relative of nested) {
    mkdirSync(dirname(join(fixture, relative)), { recursive: true });
    writeFileSync(join(fixture, relative), 'export {};\n');
  }
  assert.deepEqual(walk(fixture).sort(), [...nested].sort(),
    'no directory may be skipped by name; a nested install or build directory is drift');
});
