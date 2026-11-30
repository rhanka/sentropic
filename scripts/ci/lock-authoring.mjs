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
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  } else {
    throw new Error(`lock-authoring: unknown command ${command ?? '(none)'} (expected lock|add)`);
  }
}
