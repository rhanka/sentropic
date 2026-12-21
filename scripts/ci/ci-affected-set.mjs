#!/usr/bin/env node
// Computed affected set (owner decision 19/12, Track 01MA8VM2627DKA09YTE5T9TDR3).
// Replaces the hand-written `changes` path lists with a workspace dependency
// graph (ci-affected-set-graph.mjs), reverse transitive propagation to
// consumers, package-lock.json base..head diff mapped back to workspaces
// (ci-affected-set-lockfile.mjs), and shared tooling / root manifest changes
// that select everything. Any computation error selects everything (fail
// closed). Node only, zero Python, no network.
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  ROOT_MANIFEST_FILES, expandWorkspaces, buildGraph, affectedClosure,
  ownerWorkspace, isGlobalPath, isImagePath, isIgnoredPath, classifyArea, readJson,
} from './ci-affected-set-graph.mjs';
import { rootManifestAffected, lockfileAffected } from './ci-affected-set-lockfile.mjs';
import { computeLanes, loadBoundaries } from './ci-affected-set-lanes.mjs';

export {
  ROOT_MANIFEST_FILES, expandWorkspaces, buildGraph, affectedClosure,
  ownerWorkspace, isGlobalPath, isImagePath, isIgnoredPath, classifyArea, readJson,
  rootManifestAffected, lockfileAffected,
};

// Changed-file selection: map each changed path to its workspace, propagate to
// consumers, and apply the global / image / ignored / area rules. The root
// manifests are diffed against base when both sides are provided; without
// them the selection fails closed.
export function selectAffected({ graph, changedFiles, baseLock = null, headLock = null,
  baseRootManifest = null, headRootManifest = null }) {
  const files = [...new Set(changedFiles.map((file) => String(file).replaceAll('\\', '/').replace(/^\.\//, '')))];
  const global = files.some(isGlobalPath);
  const image = files.some(isImagePath);
  if (global) {
    return { all: true, image: true, areas: new Set(), workspaces: new Set(graph.workspaceDirs), files,
      reason: 'shared tooling or root manifest changed' };
  }
  if (files.includes('package.json')) {
    const root = rootManifestAffected(baseRootManifest, headRootManifest);
    if (root.all) {
      return { all: true, image, areas: new Set(), workspaces: new Set(graph.workspaceDirs), files, reason: root.reason };
    }
  }
  const seeds = new Set();
  const areas = new Set();
  const unowned = [];
  for (const file of files) {
    if (isIgnoredPath(file)) continue;
    if (ROOT_MANIFEST_FILES.includes(file)) continue; // handled by the diffs below
    const owner = ownerWorkspace(graph, file);
    if (owner !== null) {
      seeds.add(owner);
      continue;
    }
    const area = classifyArea(file);
    if (area !== null) {
      areas.add(area);
      continue;
    }
    unowned.push(file);
  }
  // Files outside every workspace, every known area and the ignored
  // documentation set are unknown inputs: fail closed rather than risk an
  // untested change.
  if (unowned.length > 0) {
    return { all: true, image, areas, workspaces: new Set(graph.workspaceDirs), files,
      reason: `unowned paths: ${unowned.slice(0, 5).join(', ')}` };
  }
  let lock = { all: false, workspaces: new Set(), reason: null };
  if (files.includes('package-lock.json')) {
    if (baseLock === null || headLock === null) {
      return { all: true, image, areas, workspaces: new Set(graph.workspaceDirs), files,
        reason: 'lockfile diff unavailable' };
    }
    lock = lockfileAffected(baseLock, headLock, graph);
    if (lock.all) {
      return { all: true, image, areas, workspaces: new Set(graph.workspaceDirs), files, reason: lock.reason };
    }
    for (const dir of lock.workspaces) seeds.add(dir);
  }
  const workspaces = affectedClosure(graph, seeds);
  // B2 (Helium review): thread the reverse dependency map so the lane
  // mapping can check, per affected workspace, whether its own consumer
  // chain reaches a validation lane (an unconsumed workspace with no lane
  // must select global, not zero checks).
  const consumers = {};
  for (const [dir, set] of graph.consumers ?? []) {
    consumers[dir] = [...set];
  }
  return { all: false, image, areas, workspaces, files, consumers, reason: lock.reason };
}

// --- CLI -------------------------------------------------------------------
// Usage: node scripts/ci/ci-affected-set.mjs --root <dir> --base <sha> --head <sha>
// Prints a JSON report on stdout: { all, image, areas: [tags], workspaces:
// [dirs], files, reason }. Any error prints a fail-closed report
// ({ all: true }) and exits 0 so callers never silently under-test; a caller
// that cannot even run the script must treat that as "run all" itself.
function git(rootDir, args) {
  return execFileSync('git', ['-C', rootDir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export function computeReport({ rootDir, base, head, readJsonFile = readJson, readDir }) {
  const rootManifest = readJsonFile(path.join(rootDir, 'package.json'));
  const workspaceDirs = expandWorkspaces(rootManifest.workspaces, rootDir, readDir);
  const graph = buildGraph(rootDir, workspaceDirs, readJsonFile);
  let changedFiles;
  let baseLock = null;
  let headLock = null;
  let baseRootManifest = null;
  let headRootManifest = null;
  try {
    // M1 (Helium review): --no-renames so a rename reports BOTH the old and
    // the new path. Without it `git diff --name-only` omits the old path, and
    // moving a file out of a workspace (packages/a/x.ts -> docs/x.md) would
    // not select packages/a or its dependants.
    changedFiles = git(rootDir, ['diff', '--name-only', '--no-renames', base, head]).split('\n').filter(Boolean);
    if (changedFiles.includes('package-lock.json')) {
      baseLock = JSON.parse(git(rootDir, ['show', `${base}:package-lock.json`]));
      headLock = JSON.parse(git(rootDir, ['show', `${head}:package-lock.json`]));
    }
    if (changedFiles.includes('package.json')) {
      baseRootManifest = JSON.parse(git(rootDir, ['show', `${base}:package.json`]));
      headRootManifest = JSON.parse(git(rootDir, ['show', `${head}:package.json`]));
    }
  } catch (error) {
    return { all: true, image: true, areas: [], workspaces: graph.workspaceDirs, files: [],
      reason: `computation error: ${error.message}` };
  }
  try {
    const selection = selectAffected({ graph, changedFiles, baseLock, headLock,
      baseRootManifest, headRootManifest });
    return { all: selection.all, image: selection.image,
      areas: [...(selection.areas ?? [])].sort(),
      workspaces: [...selection.workspaces].sort(), files: selection.files,
      consumers: selection.consumers ?? {},
      reason: selection.reason };
  } catch (error) {
    return { all: true, image: true, areas: [], workspaces: graph.workspaceDirs, files: changedFiles,
      reason: `computation error: ${error.message}` };
  }
}

// Lane outputs for the `changes` job (Lot 3): the report mapped through
// ci-affected-set-lanes.mjs, merged with the passthrough outputs of the
// retained dorny/paths-filter step (publish guards and *_publish filters).
// Any failure — including an unmapped boundaries validation lane — selects
// every lane (fail closed) so a broken computation can never under-test.
export function computeLaneOutputs({ rootDir, base, head, passthrough = {} }) {
  const failClosed = (reason) => {
    const lanes = computeLanes({ all: true, image: true, areas: [], workspaces: [], files: [] });
    return { ...lanes, ...passthrough, affected_set_error: reason };
  };
  let report;
  try {
    report = computeReport({ rootDir, base, head });
  } catch (error) {
    return failClosed(`computation error: ${error.message}`);
  }
  try {
    const boundaries = loadBoundaries(rootDir);
    const lanes = computeLanes(report, { boundaries });
    // Surface a fail-closed report's reason instead of hiding it behind an
    // empty error string (Helium review minor): the selection is still
    // fail-closed, but the operator must see why.
    const error = report.all && report.reason ? String(report.reason) : '';
    return { ...lanes, ...passthrough, affected_set_error: error };
  } catch (error) {
    return failClosed(`lane mapping error: ${error.message}`);
  }
}

const invokedAsScript = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedAsScript) {
  const args = process.argv.slice(2);
  const option = (name, fallback = null) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
  };
  const rootDir = path.resolve(option('root', '.'));
  const base = option('base');
  const head = option('head', 'HEAD');
  if (args.includes('--lanes')) {
    // Lot 3 wiring: emit the `changes` job lane outputs. --passthrough-json
    // carries the retained dorny/paths-filter step outputs (publish guards
    // and *_publish filters); they pass through unchanged. Without --base
    // the selection fails closed (every lane true).
    let passthrough = {};
    try {
      passthrough = JSON.parse(option('passthrough-json', '{}'));
    } catch (error) {
      passthrough = {};
    }
    // Without --base the selection fails closed (every lane true); build the
    // fail-closed outputs directly instead of computing a HEAD..HEAD diff
    // only to overwrite it (Helium review minor).
    const outputs = base
      ? computeLaneOutputs({ rootDir, base, head, passthrough })
      : { ...computeLanes({ all: true, image: true, areas: [], workspaces: [], files: [] }),
        ...passthrough,
        affected_set_error: 'computation error: --base is required' };
    const outFile = process.env.GITHUB_OUTPUT;
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
    if (outFile) {
      fs.appendFileSync(outFile, `${lines.join('\n')}\n`);
    } else {
      process.stdout.write(`${lines.join('\n')}\n`);
    }
  } else {
    let report;
    if (!base) {
      report = { all: true, image: true, areas: [], workspaces: [], files: [],
        reason: 'computation error: --base is required' };
    } else {
      try {
        report = computeReport({ rootDir, base, head });
      } catch (error) {
        report = { all: true, image: true, areas: [], workspaces: [], files: [],
          reason: `computation error: ${error.message}` };
      }
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
}
