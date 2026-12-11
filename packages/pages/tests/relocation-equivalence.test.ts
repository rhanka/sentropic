import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
const baseline = JSON.parse(readFileSync(join(root, 'equivalence.json'), 'utf8')) as Baseline;

function walk(directory: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    // Install and build outputs are not relocated sources.
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') found.push(...walk(directory, relative));
    } else if (entry.isFile()) {
      found.push(relative);
    }
  }
  return found;
}

function digest(path: string) {
  return createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
}

test('baseline pins only in-package paths and names the post-relocation additions', () => {
  for (const path of [...Object.keys(baseline.files), ...baseline.addedAfterRelocation]) {
    assert.doesNotMatch(path, /(^\/|^[A-Za-z]:|(^|\/)\.\.(\/|$))/, `${path} must be package-relative`);
  }
  assert.equal(Object.keys(baseline.files).length, new Set(Object.keys(baseline.files)).size);
  for (const path of baseline.addedAfterRelocation) assert.ok(existsSync(join(root, path)), `${path} no longer exists`);
});

test('every relocated file still matches the pinned sentropic-apps digest', () => {
  const drift: string[] = [];
  for (const [path, pinned] of Object.entries(baseline.files)) {
    if (!existsSync(join(root, path))) {
      drift.push(`${path}: removed`);
      continue;
    }
    const actual = digest(path);
    if (actual !== pinned) drift.push(`${path}: ${pinned} -> ${actual}`);
  }
  assert.deepEqual(drift, [], `Relocated files drifted from ${baseline.source.repository}@${baseline.source.commit}; `
    + 're-author packages/pages/equivalence.json when the divergence is intended');
});

test('no file under the walked roots is unaccounted for by the baseline', () => {
  const pinned = new Set([...Object.keys(baseline.files), ...baseline.addedAfterRelocation]);
  const walked = [...baseline.roots.flatMap((entry) => walk(root, entry)), ...baseline.topLevel];
  assert.deepEqual(walked.filter((path) => !pinned.has(path)).sort(), [],
    'every relocated or added file must be listed in packages/pages/equivalence.json');
  assert.deepEqual([...pinned].filter((path) => !walked.includes(path)).sort(), [],
    'the baseline must not list files that are gone');
});
