#!/usr/bin/env node
/**
 * Reproducible cross-repo Remote scope counter (PR-S-CM2).
 *
 * Parity rule: `isProductionPath` matches `h2a/scripts/check-prod-lines.mjs`.
 * Count method (REVIEW-opus55):
 * - Headline: cumulative file-state lines at pinned SHAs (sentropic / (sentropic + h2a)).
 * - Secondary: net-new added lines on merged/branch diffs (excludes G0 tooling).
 * - Move sources remain counted on the h2a side until deleted in PR-H2/PR-H3.
 * - `workspace-store` is excluded from the sentropic numerator (REVIEW-opus55 D4).
 *
 * Usage:
 *   node scripts/remote-scope-count.mjs \
 *     --sentropic <repoPath> --sentropic-ref <sha|HEAD> \
 *     --h2a <repoPath> --h2a-ref <sha|origin/main> \
 *     [--sentropic-base <sha>] [--manifest scripts/remote-scope-manifest.json] \
 *     [--json]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST_PATH = join(SCRIPT_DIR, 'remote-scope-manifest.json');

const EXCLUDED_DIRS = new Set([
  'test', 'tests', '__tests__', '__snapshots__', 'fixtures', '__fixtures__',
  'docs', 'doc', 'vendor', 'dist', 'build', 'out', 'target', 'generated', 'focus-vendor',
  'node_modules', 'coverage', 'tmp', '.h2a-tmp', '.qual-tmp',
]);
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'Cargo.lock', 'go.sum',
]);
const DOC_FILE = /\.(md|markdown|mdx|rst|adoc)$/i;
const TEST_FILE = /(^test[-_.])|([-_.](test|spec)[-_.])|([-_.]test$)/;
const GENERATED_FILE = /(\.min\.(js|css|mjs|cjs)$)|(\.map$)|(\.bundle\.)|(\.generated\.)|(\.tsbuildinfo$)|(\.snap$)/i;

function normalizePath(raw) {
  return String(raw ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
}

/** Exact parity with h2a `scripts/check-prod-lines.mjs`. */
export function isProductionPath(raw) {
  const path = normalizePath(raw);
  if (!path) return false;
  const parts = path.split('/').filter(Boolean);
  const base = parts[parts.length - 1];
  if (parts.some((part) => EXCLUDED_DIRS.has(part))) return false;
  if (LOCKFILES.has(base) || DOC_FILE.test(base)) return false;
  if (TEST_FILE.test(base) || GENERATED_FILE.test(base)) return false;
  return true;
}

export function matchesManifestSide(filePath, side) {
  const p = normalizePath(filePath);
  if (!isProductionPath(p)) return false;
  if (side.excludePrefixes?.some((prefix) => p.startsWith(prefix))) return false;
  return side.includePrefixes.some((prefix) =>
    prefix.endsWith('/') ? p.startsWith(prefix) : p === prefix,
  );
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function countLinesInBlob(text) {
  if (!text) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  if (text.charCodeAt(text.length - 1) !== 10) count += 1;
  return count;
}

export function countCumulativeAtRef(repo, ref, side) {
  const rawList = git(repo, ['ls-tree', '-r', '--name-only', ref]);
  const files = rawList
    .split('\n')
    .map((s) => s.trim())
    .filter((p) => p && matchesManifestSide(p, side));
  let totalLines = 0;
  const perFile = [];
  for (const file of files) {
    const content = git(repo, ['show', `${ref}:${file}`]);
    const lines = countLinesInBlob(content);
    totalLines += lines;
    perFile.push({ path: file, lines });
  }
  return { ref: git(repo, ['rev-parse', ref]).trim(), fileCount: files.length, totalLines, perFile };
}

export function countNetNewDiff(repo, baseRef, headRef, side, g0Set) {
  const raw = git(repo, ['diff', '--numstat', '-z', `${baseRef}...${headRef}`]);
  const parts = raw.split('\0').filter(Boolean);
  let additions = 0;
  let deletions = 0;
  let g0Additions = 0;
  for (const entry of parts) {
    const tab1 = entry.indexOf('\t');
    const tab2 = entry.indexOf('\t', tab1 + 1);
    if (tab1 < 0 || tab2 < 0) continue;
    const addRaw = entry.slice(0, tab1);
    const delRaw = entry.slice(tab1 + 1, tab2);
    const path = normalizePath(entry.slice(tab2 + 1));
    if (addRaw === '-' || delRaw === '-') continue;
    const add = Number(addRaw);
    const del = Number(delRaw);
    if (g0Set.has(path)) {
      g0Additions += add;
      continue;
    }
    if (!matchesManifestSide(path, side)) continue;
    additions += add;
    deletions += del;
  }
  return { baseRef, headRef, additions, deletions, net: additions - deletions, g0Additions };
}

export function computeRemoteScopeReport(options) {
  const manifest = options.manifest ?? JSON.parse(readFileSync(options.manifestPath ?? DEFAULT_MANIFEST_PATH, 'utf8'));
  const sentropic = countCumulativeAtRef(options.sentropicRepo, options.sentropicRef, manifest.sentropic);
  const h2a = countCumulativeAtRef(options.h2aRepo, options.h2aRef, manifest.h2a);
  const total = sentropic.totalLines + h2a.totalLines;
  const sentropicSharePct = total > 0 ? Number(((sentropic.totalLines / total) * 100).toFixed(2)) : 0;
  const g0Set = new Set(manifest.g0ExcludedTooling ?? []);
  const netNewSentropic = options.sentropicBase
    ? countNetNewDiff(options.sentropicRepo, options.sentropicBase, options.sentropicRef, manifest.sentropic, g0Set)
    : null;
  return {
    schema: 'sentropic.remote-scope-report.v1',
    sentropic: { ref: sentropic.ref, fileCount: sentropic.fileCount, totalLines: sentropic.totalLines },
    h2a: { ref: h2a.ref, fileCount: h2a.fileCount, totalLines: h2a.totalLines },
    combinedLines: total,
    sentropicSharePct,
    indicativeTargetPct: 90,
    netNewSentropic,
    g0ExcludedTooling: manifest.g0ExcludedTooling ?? [],
  };
}

function parseCli(argv) {
  const opts = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--sentropic') opts.sentropicRepo = argv[++i];
    else if (arg === '--sentropic-ref') opts.sentropicRef = argv[++i];
    else if (arg === '--sentropic-base') opts.sentropicBase = argv[++i];
    else if (arg === '--h2a') opts.h2aRepo = argv[++i];
    else if (arg === '--h2a-ref') opts.h2aRef = argv[++i];
    else if (arg === '--manifest') opts.manifestPath = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.sentropicRepo || !opts.h2aRepo) {
    throw new Error('Required: --sentropic <path> --h2a <path>');
  }
  opts.sentropicRef = opts.sentropicRef ?? 'HEAD';
  opts.h2aRef = opts.h2aRef ?? 'origin/main';
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const report = computeRemoteScopeReport(parseCli(process.argv.slice(2)));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Remote scope cumulative report (indicative target: ${report.indicativeTargetPct}%):`);
    console.log(`  sentropic (${report.sentropic.ref.slice(0, 10)}): ${report.sentropic.totalLines} lines across ${report.sentropic.fileCount} files`);
    console.log(`  h2a       (${report.h2a.ref.slice(0, 10)}): ${report.h2a.totalLines} lines across ${report.h2a.fileCount} files`);
    console.log(`  split:    ${report.sentropicSharePct}% sentropic / ${(100 - report.sentropicSharePct).toFixed(2)}% h2a`);
    if (report.netNewSentropic) {
      const n = report.netNewSentropic;
      console.log(`  net-new sentropic (${n.baseRef.slice(0, 10)}...${n.headRef.slice(0, 10)}): +${n.additions} / -${n.deletions} (net ${n.net >= 0 ? '+' : ''}${n.net}); G0 tooling excluded: +${n.g0Additions}`);
    }
  }
}
