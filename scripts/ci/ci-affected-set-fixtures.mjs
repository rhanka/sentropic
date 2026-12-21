// Shared fixture builders for the ci-affected-set test suites. Builds
// workspace trees in temp dirs: root package.json with workspaces, one
// package.json per workspace, optional lockfiles.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandWorkspaces, buildGraph } from './ci-affected-set-graph.mjs';

export function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ci-affected-set-'));
}

export function fixture(root, workspaces, manifests, locks = {}) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture-root', private: true, workspaces,
    ...(locks.rootManifest ?? {}),
  }, null, 2));
  for (const [dir, manifest] of Object.entries(manifests)) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify(manifest, null, 2));
  }
  for (const [name, lock] of Object.entries(locks)) {
    if (name === 'rootManifest') continue;
    fs.writeFileSync(path.join(root, name), JSON.stringify(lock, null, 2));
  }
}

// 4-level chain: D depends on C, C on B, B on A (A <- B <- C <- D), plus an
// isolated workspace no one depends on.
export function chainFixture(root) {
  fixture(root, ['packages/*'], {
    'packages/a': { name: '@fixture/a', version: '1.0.0' },
    'packages/b': { name: '@fixture/b', version: '1.0.0', dependencies: { '@fixture/a': '^1.0.0' } },
    'packages/c': { name: '@fixture/c', version: '1.0.0', dependencies: { '@fixture/b': '^1.0.0' } },
    'packages/d': { name: '@fixture/d', version: '1.0.0', dependencies: { '@fixture/c': '^1.0.0' } },
    'packages/isolated': { name: '@fixture/isolated', version: '1.0.0' },
  });
}

export function graphOf(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return buildGraph(root, expandWorkspaces(manifest.workspaces, root));
}
