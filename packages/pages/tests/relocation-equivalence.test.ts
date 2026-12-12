import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Executable form of the M1 relocation proof (REVIEW-m1c-r2 open residual:
// "executable equivalence guard instead of the EQUIVALENCE.md prose").
// `equivalence.json` pins the SHA-256 of every file relocated verbatim from
// sentropic-apps 176512a plus the files added after the relocation. A content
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
    // Install and build outputs are not relocated sources.
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') found.push(...walk(directory, relative));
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
    + 're-author packages/pages/equivalence.json when the divergence is intended');
});

test('no file under the walked roots is unaccounted for by the baseline', () => {
  const pinned = new Set([...Object.keys(baseline.files), ...baseline.addedAfterRelocation]);
  for (const path of baseline.topLevel) {
    assert.ok(!path.includes('/') && lstatSync(join(root, path)).isFile(), `${path}: expected a top-level regular file`);
  }
  const walked = [...baseline.roots.flatMap((entry) => walk(root, entry)), ...baseline.topLevel];
  assert.deepEqual(walked.filter((path) => !pinned.has(path)).sort(), [],
    'every relocated or added file must be listed in packages/pages/equivalence.json');
  assert.deepEqual([...pinned].filter((path) => !walked.includes(path)).sort(), [],
    'the baseline must not list files that are gone');
});

test('the relocation walk rejects symlinks both under a root and as a root', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'pages-equivalence-'));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  symlinkSync(join(root, 'core'), join(fixture, 'alias'));
  assert.throws(() => walk(fixture), /alias.*expected a regular file or directory/);
  assert.throws(() => walk(fixture, 'alias'), /alias.*expected a directory/);
});
