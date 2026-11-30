#!/usr/bin/env node
// Single dedicated dependency/lock authoring command.
//
// This module is the only place allowed to resolve new dependency graphs:
// every Makefile maintenance recipe, the L5 toolchain snapshot and the
// tool/consumer catalog renewal execute through it. It refuses CI, requires
// explicit --write-locks, and always passes --no-audit --no-fund; lock flows
// additionally enforce --package-lock-only --ignore-scripts. The textual
// guard (ci-lockfile-installs.mjs) exempts exactly this file.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// Install a named dependency into a dev container (preserves install-ui/api behavior:
// a real install, so lifecycle scripts of the new dependency still run).
export function addDependency(
  { prefix, saveDev = false, specs = [] } = {},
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
  const args = ['install', '--prefix', prefix, ...specs];
  if (saveDev) args.push('--save-dev');
  args.push('--no-audit', '--no-fund');
  return run(args);
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0 || i + 1 >= argv.length) throw new Error(`lock-authoring: missing value for ${flag}`);
  return argv[i + 1];
}

// Regenerate the committed L5 toolchain snapshot (moved from pack.mjs
// refreshToolchainSnapshot; adds --ignore-scripts like every lock flow).
export function snapshotToolchain(
  rootDir,
  { run = defaultRun, env = process.env } = {},
) {
  if (env.CI) throw new Error('Lock authoring is forbidden in CI');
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
    run(['ci', '--prefix', tmp, '--no-audit', '--no-fund'],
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

// Renew every tool/consumer catalog profile (moved from update-tool-locks.mjs).
export function renewCatalogs(
  { run = defaultRun, env = process.env, writeLocks = process.argv.includes('--write-locks') } = {},
) {
  requireAuthoring({ env, writeLocks });
  for (const catalogName of ['tool-locks.json', 'consumer-locks.json']) {
    const catalogUrl = new URL(`./${catalogName}`, import.meta.url);
    const catalog = JSON.parse(readFileSync(catalogUrl));
    for (const [key, profile] of Object.entries(catalog)) {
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
    }
    const text = '{\n' + Object.entries(catalog).map(([key, value]) => `  ${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',\n') + '\n}\n';
    writeFileSync(catalogUrl, text);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const writeLocks = argv.includes('--write-locks');
  const [command, ...rest] = argv.filter((a) => a !== '--write-locks');
  if (command === 'lock') {
    lockPackage(
      {
        prefix: rest.includes('--prefix') ? argValue(rest, '--prefix') : undefined,
        noWorkspaces: rest.includes('--no-workspaces'),
        workspacesRoot: rest.includes('--workspaces-root'),
        legacyPeerDeps: rest.includes('--legacy-peer-deps'),
        shallow: rest.includes('--shallow'),
      },
      { writeLocks },
    );
  } else if (command === 'add') {
    const saveDev = rest.includes('--save-dev');
    const positionals = rest.filter((a) => a !== '--save-dev' && a !== '--prefix');
    const prefix = rest.includes('--prefix') ? argValue(rest, '--prefix') : undefined;
    const specs = positionals.includes('--') ? positionals.slice(positionals.indexOf('--') + 1) : positionals;
    addDependency({ prefix, saveDev, specs }, { writeLocks });
  } else if (command === 'snapshot-toolchain') {
    if (!writeLocks) throw new Error('Lock authoring requires explicit --write-locks outside CI');
    snapshotToolchain(rest.includes('--root') ? argValue(rest, '--root') : process.cwd());
  } else if (command === 'renew-catalog') {
    renewCatalogs({ writeLocks });
  } else {
    throw new Error(`lock-authoring: unknown command ${command ?? '(none)'} (expected lock|add|snapshot-toolchain|renew-catalog)`);
  }
}
