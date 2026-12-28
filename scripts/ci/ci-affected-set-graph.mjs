#!/usr/bin/env node
// Workspace graph for the computed affected set (owner decision 19/12,
// Track 01MA8VM2627DKA09YTE5T9TDR3). Pure functions over fixture-friendly
// inputs: no network, no git, reads only the files it is given. Node only,
// zero Python.
import fs from 'node:fs';
import path from 'node:path';

export const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// Shared tooling: any of these changed => run everything. The root manifests
// (package.json, package-lock.json) are NOT in this list: they are diffed
// against base and mapped to the workspaces they actually affect.
export const GLOBAL_PATTERNS = [
  /^Makefile$/,
  /^docker-compose[^/]*\.yml$/,
  /^\.github\/workflows\//,
  /^scripts\/ci\//,
  /^\.dockerignore$/,
  /^[^/]+\.config\.[^/]+$/,
  /^\.security\//,
];

// Root manifests are classified by a base..head diff, never blanket-global.
export const ROOT_MANIFEST_FILES = ['package.json', 'package-lock.json'];

// Image build inputs: Docker/base-image changes must keep selecting the image
// jobs until k8s covers each image (Q1 correction 19/12: nothing removed yet).
export const IMAGE_PATTERNS = [
  /(^|\/)Dockerfile[^/]*$/,
  /(^|\/)\.dockerignore$/,
  /^docker-compose[^/]*\.yml$/,
  /^deploy\/k8s\//,
];

// Paths that never affect any workspace or job: documentation and branch
// bookkeeping. Everything else outside the workspaces fails closed.
// B4 (Helium review): Markdown is ignored ONLY in anchored documentation
// locations or under a documentation basename (README.md, CHANGELOG.md...)
// OUTSIDE code directories. A blanket /\.md$/ silently dropped runtime and
// test-fixture Markdown (packages/skills/src/bundles/**/SKILL.md loaded at
// runtime, packages/harness/skills/**/SKILL.md asserted by tests, e2e
// fixtures read by specs, api/tests/fixtures/**/README.md golden inputs).
// Any .md under src/, skills/, tests/, fixtures/ or e2e/ is a real input
// and must be selected, whatever its basename.
export const CODE_DIR_SEGMENTS = ['src', 'skills', 'tests', 'fixtures', 'test', 'e2e'];

// Documentation basenames ignored outside code directories.
export const DOC_BASENAMES = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md',
  'AUTHORS.md', 'CODE_OF_CONDUCT.md', 'LICENSE.md', 'NOTICE.md', 'SECURITY.md'];

export function isDocBasenameMarkdown(file) {
  const normalized = String(file).replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized.endsWith('.md')) return false;
  const segments = normalized.split('/');
  const basename = segments[segments.length - 1];
  if (!DOC_BASENAMES.includes(basename)) return false;
  // Never ignore a documentation basename inside a code directory: golden
  // fixtures and runtime templates named README.md are real test inputs.
  const dirs = segments.slice(0, -1);
  return !dirs.some((segment) => CODE_DIR_SEGMENTS.includes(segment));
}

export const IGNORED_PATTERNS = [
  /^docs\//,
  /^plan\//,
  /^rules\//,
  /^spec\//,
  /^track\//,
  /^\.track\//,
  /^tmp\//,
  /^\.tmp\//,
  // Agent rules and installed skill-pack copies (generated from
  // packages/harness/skills, whose canonical sources ARE workspace inputs).
  /^\.claude\//,
  /^\.cursor\//,
  /^\.codex\//,
  /^\.gemini\//,
  /^\.components\//,
  /^\.h2a\//,
  /^\.graphify\//,
  /^\.github\/[^/]+\.md$/,
  /^\.security\//,
  // Root-level Markdown bookkeeping only (anchored: no slash before .md).
  /^[^/]+\.md$/,
];

// Known code areas outside the npm workspaces. Each changed path there is
// reported as an area tag; the ci.yml wiring maps every area tag to at least
// one lane (asserted by the static regression test). Paths matching no known
// area and no workspace fail closed.
export const AREA_PATTERNS = [
  ['apps/auth-idp', /^apps\/auth-idp\//],
  ['apps/artifact-content', /^apps\/artifact-content\//],
  ['apps/instance', /^apps\/instance\//],
  ['apps/sandbox-node', /^apps\/sandbox-node\//],
  ['apps', /^apps\//],
  ['e2e', /^e2e\//],
  ['deploy', /^deploy\//],
  ['tools', /^tools\//],
  ['scripts', /^scripts\//],
];

export function isGlobalPath(file) {
  return GLOBAL_PATTERNS.some((pattern) => pattern.test(file));
}

export function isImagePath(file) {
  return IMAGE_PATTERNS.some((pattern) => pattern.test(file));
}

export function isIgnoredPath(file) {
  // Even README.md is part of the digest-pinned package consumed by Remote.
  if (file.startsWith('packages/chat-ui/')) return false;
  return IGNORED_PATTERNS.some((pattern) => pattern.test(file))
    || isDocBasenameMarkdown(file);
}

export function classifyArea(file) {
  for (const [area, pattern] of AREA_PATTERNS) {
    if (pattern.test(file)) return area;
  }
  return null;
}

// Minimal workspace-glob matching: `packages/*` (single star, one segment),
// exact directories. Anything more complex is a computation error (fail closed).
export function expandWorkspaces(patterns, rootDir, readDir = fs.readdirSync) {
  const dirs = new Set();
  for (const raw of patterns ?? []) {
    const pattern = String(raw).replace(/\/+$/, '');
    if (pattern.endsWith('/*')) {
      const parent = path.join(rootDir, pattern.slice(0, -2));
      let entries = [];
      try {
        entries = readDir(parent, { withFileTypes: true });
      } catch {
        throw new Error(`workspaces parent unreadable: ${pattern}`);
      }
      for (const entry of entries) {
        if (entry.isDirectory()) dirs.add(path.join(pattern.slice(0, -2), entry.name));
      }
    } else if (pattern.includes('*')) {
      throw new Error(`unsupported workspaces glob: ${pattern}`);
    } else {
      dirs.add(pattern);
    }
  }
  return [...dirs].sort();
}

export function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`unreadable manifest: ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`unparseable manifest: ${file}`);
  }
}

// Build the workspace graph: nodes are workspace directories, edges point from
// a workspace to the workspaces it depends on (any dependency field).
export function buildGraph(rootDir, workspaceDirs, readJsonFile = readJson) {
  const byName = new Map();
  const manifests = new Map();
  for (const dir of workspaceDirs) {
    const manifest = readJsonFile(path.join(rootDir, dir, 'package.json'));
    if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
      throw new Error(`workspace without a name: ${dir}`);
    }
    if (byName.has(manifest.name)) {
      throw new Error(`duplicate workspace name: ${manifest.name}`);
    }
    byName.set(manifest.name, dir);
    manifests.set(dir, manifest);
  }
  // consumers.get(dep) = workspaces that depend on dep (reverse edges).
  const consumers = new Map([...byName.values()].map((dir) => [dir, new Set()]));
  for (const [dir, manifest] of manifests) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of Object.keys(manifest[field] ?? {})) {
        const target = byName.get(name);
        if (target === undefined) continue; // external dependency
        if (target === dir) throw new Error(`workspace depends on itself: ${dir}`);
        consumers.get(target).add(dir);
      }
    }
  }
  return { byName, manifests, consumers, workspaceDirs: [...byName.values()].sort() };
}

// Reverse transitive closure: everything that consumes any of the seeds,
// directly or through a chain of workspace dependencies.
export function affectedClosure(graph, seeds) {
  const affected = new Set();
  const queue = [...seeds];
  while (queue.length > 0) {
    const dir = queue.shift();
    if (affected.has(dir)) continue;
    affected.add(dir);
    for (const consumer of graph.consumers.get(dir) ?? []) {
      if (!affected.has(consumer)) queue.push(consumer);
    }
  }
  return affected;
}

// Map a changed file to the workspace directory that owns it, or null.
export function ownerWorkspace(graph, file) {
  const normalized = String(file).replaceAll('\\', '/').replace(/^\.\//, '');
  let best = null;
  for (const dir of graph.workspaceDirs) {
    if (normalized === dir || normalized.startsWith(`${dir}/`)) {
      if (best === null || dir.length > best.length) best = dir;
    }
  }
  return best;
}

// Package name of a lockfile `packages` key: the segment after the last
// `node_modules/`, or null for workspace/root entries.
export function lockEntryName(key) {
  const marker = 'node_modules/';
  const index = key.lastIndexOf(marker);
  if (index < 0) return null;
  return key.slice(index + marker.length);
}
