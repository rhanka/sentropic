#!/usr/bin/env node
// Single dedicated dependency/lock authoring command.
//
// This module is the only place allowed to resolve new dependency graphs:
// every Makefile maintenance recipe, the L5 toolchain snapshot and the
// tool/consumer catalog renewal execute through it. It refuses CI, requires
// explicit --write-locks, and always passes --no-audit --no-fund; lock flows
// additionally enforce --package-lock-only --ignore-scripts. The textual
// guard (ci-lockfile-installs.mjs) confines every reference to this module,
// update-tool-locks.mjs and --snapshot-toolchain to those exact entrypoints.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { TOOLCHAIN_SNAPSHOT_FILES, parseToolchainSpecs, toolchainPackageJson } from '../../tools/memory-mcp-l5/build-inputs.mjs';

function requireAuthoring({ env = process.env, writeLocks = process.argv.includes('--write-locks') } = {}) {
  if (env.CI) throw new Error('Lock authoring is forbidden in CI');
  if (!writeLocks) throw new Error('Lock authoring requires explicit --write-locks outside CI');
}

function defaultRun(args, opts = {}) {
  const result = spawnSync('npm', args, { stdio: 'inherit', ...opts });
  if (result.status !== 0) throw new Error(`Lock authoring failed: npm ${args.join(' ')}`);
  return result;
}

// Regenerate a lockfile without touching node_modules.
export function lockPackage(
  { prefix, noWorkspaces = false, workspacesRoot = false, legacyPeerDeps = false, shallow = false } = {},
  { run = defaultRun, env = process.env, writeLocks = process.argv.includes('--write-locks') } = {},
) {
  requireAuthoring({ env, writeLocks });
  if (!prefix) throw new Error('lockPackage requires --prefix <dir>');
  if (noWorkspaces && workspacesRoot) throw new Error('lockPackage: --no-workspaces conflicts with --workspaces-root');
  const args = ['install', '--prefix', prefix, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (noWorkspaces) args.push('--workspaces=false');
  if (workspacesRoot) args.push('--workspaces', '--include-workspace-root');
  if (legacyPeerDeps) args.push('--legacy-peer-deps');
  if (shallow) args.push('--install-strategy=shallow');
  return run(args);
}

// Install a named dependency into a workspace member (preserves install-ui/api
// behavior: a real install, so lifecycle scripts of the new dependency still run).
// The install resolves against the workspace root (--prefix <root> --workspace
// <member>) so hoisting, root overrides and the root lockfile apply; member-dir
// prefixes are never used, keeping node_modules off the bind-mounted host tree.
export function addDependency(
  { prefix, workspace, saveDev = false, specs = [] } = {},
  { run = defaultRun, env = process.env, writeLocks = process.argv.includes('--write-locks') } = {},
) {
  requireAuthoring({ env, writeLocks });
  if (!prefix) throw new Error('addDependency requires --prefix <dir>');
  if (!Array.isArray(specs) || specs.length === 0) throw new Error('addDependency requires at least one spec');
  for (const spec of specs) {
    if (typeof spec !== 'string' || spec.startsWith('-') || spec.length === 0) {
      throw new Error(`addDependency refuses spec: ${spec}`);
    }
  }
  const args = ['install', '--prefix', prefix];
  if (workspace) args.push('--workspace', workspace);
  args.push(...specs);
  if (saveDev) args.push('--save-dev');
  args.push('--no-audit', '--no-fund');
  return run(args);
}

const AUTHORING_COMMANDS = ['lock', 'add', 'snapshot-toolchain', 'renew-catalog'];
const VALUE_FLAGS = new Set(['--prefix', '--workspace', '--root', '--profile']);

// Targeted renewal: --profile <pattern> (repeatable, also --profile=<pattern>)
// selects catalog profiles whose key contains the pattern, or exactly matches
// `<catalog>:<key>`. No pattern selects every profile. An unknown pattern fails
// closed so a typo never silently refreshes the whole catalog.
export function parseProfileArgs(argv) {
  const patterns = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--profile') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--profile requires a value');
      patterns.push(value);
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!value) throw new Error('--profile requires a value');
      patterns.push(value);
    }
  }
  return patterns;
}

export function selectProfiles(entries, patterns) {
  if (!patterns.length) return [...entries];
  const selected = [];
  const seen = new Set();
  for (const pattern of patterns) {
    const hits = entries.filter(({ catalog, key }) =>
      key === pattern || key.includes(pattern) || `${catalog}:${key}` === pattern);
    if (!hits.length) throw new Error(`No committed tool profile matches --profile: ${pattern}`);
    for (const hit of hits) {
      const id = `${hit.catalog}:${hit.key}`;
      if (!seen.has(id)) { seen.add(id); selected.push(hit); }
    }
  }
  return selected;
}

// Strict CLI parsing: option scanning stops at `--`, flag-like option values are
// rejected, and unknown flags fail closed.
export function parseAuthoringArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') break;
    if (VALUE_FLAGS.has(argv[i])) {
      const value = argv[i + 1];
      if (value === undefined || value === '--' || value.startsWith('-')) {
        throw new Error(`lock-authoring: missing value for ${argv[i]}`);
      }
    }
  }
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      'write-locks': { type: 'boolean', default: false },
      prefix: { type: 'string' },
      workspace: { type: 'string' },
      root: { type: 'string' },
      'save-dev': { type: 'boolean', default: false },
      'no-workspaces': { type: 'boolean', default: false },
      'workspaces-root': { type: 'boolean', default: false },
      'legacy-peer-deps': { type: 'boolean', default: false },
      shallow: { type: 'boolean', default: false },
      profile: { type: 'string', multiple: true, default: [] },
    },
    strict: true,
    allowPositionals: true,
  });
  for (const key of ['prefix', 'workspace', 'root']) {
    if (typeof values[key] === 'string' && values[key].startsWith('-')) {
      throw new Error(`lock-authoring: missing value for --${key}`);
    }
  }
  const [command, ...specs] = positionals;
  if (!AUTHORING_COMMANDS.includes(command)) {
    throw new Error(`lock-authoring: unknown command ${command ?? '(none)'} (expected lock|add|snapshot-toolchain|renew-catalog)`);
  }
  return {
    command,
    writeLocks: values['write-locks'] === true,
    prefix: values.prefix,
    workspace: values.workspace,
    root: values.root,
    saveDev: values['save-dev'] === true,
    noWorkspaces: values['no-workspaces'] === true,
    workspacesRoot: values['workspaces-root'] === true,
    legacyPeerDeps: values['legacy-peer-deps'] === true,
    shallow: values.shallow === true,
    profiles: values.profile ?? [],
    specs,
  };
}

// Regenerate the committed L5 toolchain snapshot (moved from pack.mjs
// refreshToolchainSnapshot; adds --ignore-scripts like every lock flow).
export function snapshotToolchain(
  rootDir,
  { run = defaultRun, env = process.env, writeLocks = process.argv.includes('--write-locks') } = {},
) {
  requireAuthoring({ env, writeLocks });
  const makefileText = readFileSync(resolve(rootDir, 'Makefile'), 'utf8');
  const pkgDoc = toolchainPackageJson(parseToolchainSpecs(makefileText));
  const tmp = mkdtempSync(join(tmpdir(), 'toolchain-snap-'));
  try {
    writeFileSync(join(tmp, 'package.json'), `${JSON.stringify(pkgDoc, null, 2)}\n`);
    run(['install', '--prefix', tmp, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund'],
      { stdio: 'inherit', env: { ...env, npm_config_cache: '/tmp/npm-cache' } });
    const lockPath = existsSync(join(tmp, 'package-lock.json')) ? join(tmp, 'package-lock.json')
      : join(tmp, 'node_modules', '.package-lock.json');
    if (!existsSync(lockPath)) throw new Error('lock-authoring: toolchain snapshot produced no package lock');
    const lockDoc = JSON.parse(readFileSync(lockPath, 'utf8'));
    for (const [name, version] of Object.entries(pkgDoc.dependencies)) {
      const record = lockDoc.packages?.[`node_modules/${name}`];
      if (!record || record.version !== version) {
        throw new Error(`lock-authoring: toolchain snapshot resolved ${name}@${record?.version} instead of ${version}`);
      }
    }
    for (const bin of ['tsc', 'api-extractor']) {
      if (!existsSync(join(tmp, 'node_modules', '.bin', bin))) {
        throw new Error(`lock-authoring: toolchain snapshot lacks .bin/${bin}`);
      }
    }
    if (lockPath !== join(tmp, 'package-lock.json')) {
      writeFileSync(join(tmp, 'package-lock.json'), readFileSync(lockPath));
    }
    rmSync(join(tmp, 'node_modules'), { recursive: true, force: true });
    run(['ci', '--prefix', tmp, '--ignore-scripts', '--no-audit', '--no-fund'],
      { stdio: 'inherit', env: { ...env, npm_config_cache: '/tmp/npm-cache' } });
    for (const bin of ['tsc', 'api-extractor']) {
      if (!existsSync(join(tmp, 'node_modules', '.bin', bin))) {
        throw new Error(`lock-authoring: toolchain snapshot replay lacks .bin/${bin}`);
      }
    }
    const written = [];
    const pkgRel = TOOLCHAIN_SNAPSHOT_FILES.find((entry) => entry.endsWith('.package.json'));
    const lockRel = TOOLCHAIN_SNAPSHOT_FILES.find((entry) => entry.endsWith('.package-lock.json'));
    mkdirSync(dirname(resolve(rootDir, pkgRel)), { recursive: true });
    writeFileSync(resolve(rootDir, pkgRel), `${JSON.stringify(pkgDoc, null, 2)}\n`);
    writeFileSync(resolve(rootDir, lockRel), `${JSON.stringify(lockDoc, null, 2)}\n`);
    for (const rel of [pkgRel, lockRel]) {
      written.push({ path: rel, sha256: createHash('sha256').update(readFileSync(resolve(rootDir, rel))).digest('hex') });
    }
    console.log(JSON.stringify({ mode: 'snapshot-toolchain', specs: pkgDoc.dependencies, files: written }, null, 2));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Renew tool/consumer catalog profiles (moved from update-tool-locks.mjs).
// Empty profiles renews every profile; otherwise only matching profiles are
// re-solved and only touched catalogs are rewritten.
export function renewCatalogs(
  { run = defaultRun, env = process.env, writeLocks = process.argv.includes('--write-locks'), catalogDir = dirname(fileURLToPath(import.meta.url)), profiles = [] } = {},
) {
  requireAuthoring({ env, writeLocks });
  const catalogs = new Map();
  const entries = [];
  for (const catalogName of ['tool-locks.json', 'consumer-locks.json']) {
    const catalogPath = join(catalogDir, catalogName);
    const catalog = JSON.parse(readFileSync(catalogPath));
    catalogs.set(catalogName, { path: catalogPath, catalog });
    for (const [key, profile] of Object.entries(catalog)) entries.push({ catalog: catalogName, key, profile });
  }
  const selected = selectProfiles(entries, profiles);
  const touched = new Set();
  for (const { catalog: catalogName, key, profile } of selected) {
    const prefix = mkdtempSync(join(tmpdir(), 'ci-lock-update-'));
    try {
      writeFileSync(join(prefix, 'package.json'), JSON.stringify(profile.manifest));
      const args = ['install', '--prefix', prefix, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'];
      if (profile.shallow) args.push('--install-strategy=shallow');
      run(args, { stdio: 'inherit' });
      profile.lock = JSON.parse(readFileSync(join(prefix, 'package-lock.json')));
      console.log(`Updated ${key}`);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
    touched.add(catalogName);
  }
  for (const catalogName of touched) {
    const { path: catalogPath, catalog } = catalogs.get(catalogName);
    const text = '{\n' + Object.entries(catalog).map(([key, value]) => `  ${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',\n') + '\n}\n';
    writeFileSync(catalogPath, text);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseAuthoringArgv(process.argv.slice(2));
  if (parsed.command === 'lock') {
    lockPackage(
      {
        prefix: parsed.prefix,
        noWorkspaces: parsed.noWorkspaces,
        workspacesRoot: parsed.workspacesRoot,
        legacyPeerDeps: parsed.legacyPeerDeps,
        shallow: parsed.shallow,
      },
      { writeLocks: parsed.writeLocks },
    );
  } else if (parsed.command === 'add') {
    addDependency(
      { prefix: parsed.prefix, workspace: parsed.workspace, saveDev: parsed.saveDev, specs: parsed.specs },
      { writeLocks: parsed.writeLocks },
    );
  } else if (parsed.command === 'snapshot-toolchain') {
    if (!parsed.writeLocks) throw new Error('Lock authoring requires explicit --write-locks outside CI');
    snapshotToolchain(parsed.root ?? process.cwd(), { writeLocks: parsed.writeLocks });
  } else if (parsed.command === 'renew-catalog') {
    renewCatalogs({ writeLocks: parsed.writeLocks, profiles: parsed.profiles });
  }
}
