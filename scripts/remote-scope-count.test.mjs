import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isProductionPath, matchesManifestSide } from './remote-scope-count.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = JSON.parse(readFileSync(join(HERE, 'remote-scope-manifest.json'), 'utf8'));
const EXCEPTIONS = JSON.parse(readFileSync(join(HERE, 'remote-scope-exceptions.json'), 'utf8'));

const PARITY_CASES = [
  ['packages/cluster-mesh/src/workstation/link/node-adapter.ts', true],
  ['packages/h2a-runtime/src/sentropic/auth-token.ts', true],
  ['./src/a.js', true],
  ['', false],
  ['packages/cluster-mesh/tests/workstation/link.spec.ts', false],
  ['packages/h2a-runtime/src/sentropic/auth-token.test.ts', false],
  ['packages/cluster-mesh/src/workstation/__tests__/foo.ts', false],
  ['packages/cluster-mesh/src/workstation/fixtures/row.json', false],
  ['packages/cluster-mesh/dist/index.js', false],
  ['packages/cluster-mesh/README.md', false],
  ['package-lock.json', false],
  ['pnpm-lock.yaml', false],
  ['packages/foo/bar.generated.ts', false],
  ['packages/foo/bar.min.js', false],
  ['packages/foo/bar.tsbuildinfo', false],
  ['test-helper.mjs', false],
  ['packages/cluster-mesh/src/foo.snap', false],
  ['docs/design.mdx', false],
];

describe('isProductionPath parity with h2a scripts/check-prod-lines.mjs', () => {
  for (const [path, expected] of PARITY_CASES) {
    it(`${expected ? 'counts' : 'excludes'} ${JSON.stringify(path)}`, () => {
      assert.equal(isProductionPath(path), expected);
    });
  }

  it('matches live h2a check-prod-lines.mjs when sibling repo is present', async () => {
    const h2aScript = '/home/antoinefa/src/h2a/scripts/check-prod-lines.mjs';
    if (!existsSync(h2aScript)) return;
    const mod = await import(pathToFileURL(h2aScript).href);
    for (const [path] of PARITY_CASES) {
      assert.equal(isProductionPath(path), mod.isProductionPath(path), `parity mismatch for ${path}`);
    }
  });
});

describe('remote-scope manifest & exceptions invariants', () => {
  it('excludes workspace-store from sentropic numerator (D4)', () => {
    assert.equal(
      matchesManifestSide('packages/cluster-mesh/src/workspace-store/index.ts', MANIFEST.sentropic),
      false,
    );
    assert.equal(
      matchesManifestSide('packages/cluster-mesh/src/workstation/link/node-adapter.ts', MANIFEST.sentropic),
      true,
    );
  });

  it('counts every declared move source on the h2a side', () => {
    for (const src of MANIFEST.h2a.moveSourcesCountedOnH2a) {
      assert.equal(matchesManifestSide(src, MANIFEST.h2a), true, `missing on h2a side: ${src}`);
    }
  });

  it('has a rationale for every exception ledger entry', () => {
    assert.ok(EXCEPTIONS.entries.length > 0);
    for (const entry of EXCEPTIONS.entries) {
      assert.ok(entry.repo === 'sentropic' || entry.repo === 'h2a');
      assert.ok(entry.path.length > 0);
      assert.ok(entry.rationale.length >= 10);
    }
  });
});
