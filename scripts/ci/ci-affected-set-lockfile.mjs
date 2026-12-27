#!/usr/bin/env node
// Lockfile and root-manifest diffs for the computed affected set (owner
// decision 19/12, Track 01MA8VM2627DKA09YTE5T9TDR3). Maps a base..head
// package-lock.json diff back to the workspaces concerned by walking the
// lockfile's own dependency graph upwards. Node only, zero Python.
import { DEPENDENCY_FIELDS } from './ci-affected-set-graph.mjs';
import { isDeepStrictEqual } from 'node:util';

// Root manifest diff: root overrides / dependencies / devDependencies / peer /
// optional changes affect every workspace => select everything. A `workspaces`
// list change alone does not: the graph is rebuilt from head and discovers new
// workspaces by itself.
export function rootManifestAffected(baseManifest, headManifest) {
  if (baseManifest === null || headManifest === null) {
    return { all: true, reason: 'root manifest missing on base or head' };
  }
  for (const field of ['overrides', ...DEPENDENCY_FIELDS]) {
    if (JSON.stringify(baseManifest[field] ?? null) !== JSON.stringify(headManifest[field] ?? null)) {
      return { all: true, reason: `root ${field} changed` };
    }
  }
  return { all: false, reason: null };
}

// Lockfile diff: compare the `.packages` maps of base and head and map every
// changed entry back to the workspaces concerned. The mapping walks the
// lockfile's own dependency graph upwards from each changed entry to the
// workspace entries that transitively consume it — transitive dependencies
// declared in no workspace manifest are still attributed correctly. Link
// entries (`node_modules/<name>` with `link: true`) are canonicalized to
// their resolved workspace directory. Root-level dependency fields
// (overrides, devDependencies, ...) changing => select everything. A changed
// entry that reaches no workspace => select everything.
export function lockfileAffected(baseLock, headLock, graph, { workspaceEntryOnly = false } = {}) {
  if (baseLock === null || headLock === null) {
    throw new Error('lockfile missing on base or head');
  }
  const basePackages = baseLock.packages ?? {};
  const headPackages = headLock.packages ?? {};
  const baseRoot = basePackages[''] ?? {};
  const headRoot = headPackages[''] ?? {};
  if (workspaceEntryOnly) {
    const { packages: before, ...baseMetadata } = baseLock;
    const { packages: after, ...headMetadata } = headLock;
    if (!before || !after || !isDeepStrictEqual(baseMetadata, headMetadata)
      || !isDeepStrictEqual(before[''], after[''])) {
      return { all: true, workspaces: new Set(), reason: 'root lock metadata changed or is missing' };
    }
  }
  for (const field of ['overrides', 'devDependencies', 'dependencies', 'peerDependencies', 'optionalDependencies']) {
    if (JSON.stringify(baseRoot[field] ?? null) !== JSON.stringify(headRoot[field] ?? null)) {
      return { all: true, workspaces: new Set(), reason: `root ${field} changed` };
    }
  }
  const workspaceKeys = new Set(graph.workspaceDirs);
  // Canonical key: link entries alias their resolved workspace directory.
  const canonical = (key, packages) => {
    const entry = packages[key];
    if (entry?.link === true && typeof entry.resolved === 'string') return entry.resolved;
    return key;
  };
  // Node resolution from the declaring entry's directory: check
  // `<dir>/node_modules/<name>`, then walk up parent directories (skipping
  // directories whose last segment is `node_modules`) up to the root.
  const resolveEntry = (fromKey, name, packages) => {
    let dir = fromKey;
    for (;;) {
      const last = dir.slice(dir.lastIndexOf('/') + 1);
      if (dir === '' || last !== 'node_modules') {
        const candidate = dir === '' ? `node_modules/${name}` : `${dir}/node_modules/${name}`;
        if (Object.hasOwn(packages, candidate)) return candidate;
      }
      if (dir === '') return null;
      const cut = dir.lastIndexOf('/');
      dir = cut < 0 ? '' : dir.slice(0, cut);
    }
  };
  // Reverse edges over canonical keys: consumers.get(target) = canonical
  // entries that declare a dependency resolving to target. Base and head
  // edges are unioned so entries removed in head keep their base consumers.
  const buildReverse = (packages) => {
    const consumers = new Map();
    const add = (target, consumer) => {
      if (!consumers.has(target)) consumers.set(target, new Set());
      consumers.get(target).add(consumer);
    };
    for (const [key, entry] of Object.entries(packages)) {
      if (key === '') continue;
      const from = canonical(key, packages);
      for (const field of DEPENDENCY_FIELDS) {
        for (const name of Object.keys(entry?.[field] ?? {})) {
          const resolved = resolveEntry(key, name, packages);
          if (resolved === null) continue;
          add(canonical(resolved, packages), from);
        }
      }
    }
    return consumers;
  };
  const headConsumers = buildReverse(headPackages);
  const baseConsumers = buildReverse(basePackages);
  const consumersOf = (key) => new Set([
    ...(headConsumers.get(key) ?? []), ...(baseConsumers.get(key) ?? []),
  ]);
  const workspaces = new Set();
  const keys = new Set([...Object.keys(basePackages), ...Object.keys(headPackages)]);
  for (const key of keys) {
    if (key === '') continue;
    if (JSON.stringify(basePackages[key] ?? null) === JSON.stringify(headPackages[key] ?? null)) continue;
    if (workspaceEntryOnly && (!workspaceKeys.has(key) || !basePackages[key] || !headPackages[key]
      || basePackages[key].link || headPackages[key].link)) {
      return { all: true, workspaces: new Set(), reason: `not an existing workspace lock entry: ${key}` };
    }
    // Walk upwards from the changed entry to every workspace entry that
    // transitively consumes it. Workspace-to-workspace propagation beyond
    // the first workspace is handled by the manifest graph (affectedClosure).
    const start = Object.hasOwn(headPackages, key) ? canonical(key, headPackages) : canonical(key, basePackages);
    const reachedWorkspaces = new Set();
    const seen = new Set();
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.shift();
      if (seen.has(current)) continue;
      seen.add(current);
      if (workspaceKeys.has(current)) {
        reachedWorkspaces.add(current);
        // The stricter consumer check also follows base lock consumers past
        // the workspace boundary, even if an edge disappeared in head.
        if (!workspaceEntryOnly) continue;
      }
      for (const consumer of consumersOf(current)) {
        if (!seen.has(consumer)) queue.push(consumer);
      }
    }
    if (reachedWorkspaces.size === 0) {
      return { all: true, workspaces: new Set(), reason: `unmapped lock entry: ${key}` };
    }
    for (const dir of reachedWorkspaces) workspaces.add(dir);
  }
  return { all: false, workspaces, reason: null };
}
