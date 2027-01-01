// Fail closed on install commands that can escape a committed dependency graph.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AUTHORING_REF_MARKERS = ['lock-authoring.mjs', 'update-tool-locks.mjs', '--snapshot-toolchain'];
const AUTHORING_MAKE_TARGETS = new Set(['install-ui', 'install-ui-dev', 'install-api', 'install-api-dev',
  'lock-api', 'lock-root', 'lock-e2e', 'chat-migration-lockfiles', 'lock-idp-web', 'lock-pages', 'memory-l5-toolchain-snapshot']);
// Package-local Makefiles that own a standalone lock: one exact target each.
const PACKAGE_AUTHORING_MAKE_TARGETS = new Map([['packages/remote/Makefile', new Set(['lock-remote'])]]);
// Verbatim-copied h2a product files (big-bang port, rhanka/h2a v0.98.13-rc.17, 0f224e6c4): their
// npm strings are runtime payloads (k8s pod bootstrap, self-upgrade, tool
// descriptions, JSDoc), not CI dependency resolution. Exact files only; the
// authoring-ref and workflow checks below still apply. Reviewed exemption:
// .security/ci-lockfile-policy.json `h2a-verbatim-port-npm-strings`.
const VERBATIM_PORT_NPM_STRING_FILES = new Set([
  'packages/cluster-mesh/src/workstation/local/h2a/runtime/deploy/k8s-sidecar.ts',
  'packages/cluster-mesh/src/workstation/local/h2a/runtime/deploy/k8s-tenant.ts',
  'packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/tools.ts',
  'packages/cluster-mesh/src/workstation/local/h2a/runtime/upgrade/index.ts',
]);
// stp prints, and never runs, the command that adds its missing packages. Only the exact lines that build or
// assert this text are let through, in exact files: any other line with the same words stays refused, whatever
// runs it. Reviewed exemption: .security/ci-lockfile-policy.json `stp-displayed-install-command`.
const ASSERTED_TEXT = /(\.(?:toBe|toContain)\([`'](?:Install: )?)npm install\b/;
const DISPLAYED_COMMAND_LINES = new Map([
  ['packages/cluster-mesh/src/workstation/agent-terminal/peers.ts',
    [/^(\s*const manager = path\.split\(.*\)\.includes\('\.pnpm'\) \? 'pnpm add' : ')npm install(?=';$)/]],
  ['packages/cluster-mesh/tests/packaging/stp-chat-core.spec.ts',
    [ASSERTED_TEXT, /(\.toEqual\(\{ refused: `stp needs a package beside cluster-mesh:[^`]*\\nInstall: )npm install\b/]],
  ['packages/cluster-mesh/tests/workstation/agent-terminal/peers.spec.ts',
    [ASSERTED_TEXT, /^(\s*`Install: )npm install(?= \$\{mesh\} \$\{gateway\} \$\{bash\}`,$)/]],
  ['packages/cluster-mesh/tests/workstation/agent-terminal/program.spec.ts', [ASSERTED_TEXT]],
]);

function authorizedMakeLines(source, targets) {
  const allowed = new Set();
  const lines = source.split('\n');
  let current = null;
  lines.forEach((line, index) => {
    if (line.startsWith('\t')) {
      if (current !== null && targets.has(current)) allowed.add(index);
      return;
    }
    const header = /^([A-Za-z0-9_][A-Za-z0-9_.+~%-]*)\s*::?(\s|;|$)/.exec(line);
    if (header && !line.includes('=')) current = header[1];
    else current = null;
  });
  return allowed;
}

function authoringRefAllowed(file, line, makeAllowed, index) {
  if (!AUTHORING_REF_MARKERS.some((marker) => line.includes(marker))) return true;
  if (file === 'Makefile' || PACKAGE_AUTHORING_MAKE_TARGETS.has(file)) return makeAllowed.has(index);
  if (file === '.security/ci-lockfile-installs.mk') {
    return line.includes('update-tool-locks.mjs') && !line.includes('lock-authoring.mjs') && !line.includes('--snapshot-toolchain');
  }
  if (file === 'scripts/ci/update-tool-locks.mjs') {
    return line.includes('lock-authoring.mjs') && !line.includes('update-tool-locks.mjs') && !line.includes('--snapshot-toolchain');
  }
  if (file === 'tools/memory-mcp-l5/pack.mjs') return !line.includes('update-tool-locks.mjs');
  return false;
}

export function violations(file, source) {
  // Single dedicated authoring boundary (replaces the maintenance-targets,
  // l5-snapshot and lock-authoring exemptions): that module refuses CI,
  // requires --write-locks and enforces --package-lock-only/--ignore-scripts.
  // scripts/ci/lock-authoring.mjs is the only implementation; every other
  // reference must sit in an exact maintenance entrypoint (root or package Makefile
  // maintenance targets, the lock-ci-tools target, the tool-lock wrapper, or
  // the L5 snapshot refresh in pack.mjs).
  if (file === 'scripts/ci/lock-authoring.mjs') return [];
  source = source.replace(/\\\r?\n/g, ' ');
  const lines = source.split('\n');
  const problems = [];
  const targets = file === 'Makefile' ? AUTHORING_MAKE_TARGETS : PACKAGE_AUTHORING_MAKE_TARGETS.get(file);
  const makeAllowed = targets ? authorizedMakeLines(source, targets) : new Set();
  lines.forEach((line, i) => {
    if (/^\s*(#|\/\/|\*)/.test(line)) return;
    if (/^\s*(?:it|test)\(['"]/.test(line) || /problems\.push\(`npm install failed/.test(line)) return;
    if (!authoringRefAllowed(file, line, makeAllowed, i)) problems.push(`${file}:${i + 1}: guarded lock authoring is restricted to maintenance entrypoints`);
    if (file.startsWith('.github/workflows/') && /\bmake\b[^\n]*\b(?:install-(?:ui|api)(?:-dev)?|lock-(?:api|root|e2e|idp-web|ci-tools|remote)|memory-l5-toolchain-snapshot|chat-migration-lockfiles)\b/.test(line)) {
      problems.push(`${file}:${i + 1}: dependency lock authoring is forbidden in CI`);
    }
    const span = lines.slice(i, i + 8).join('\n');
    const verb = '(?:install|i|add|exec|x)';
    const call = new RegExp(`['"]npm['"]\\s*,\\s*\\[\\s*(?:(?:['"]--[^'"]+['"]|['"]-[^-'"][^'"]*['"])\\s*,\\s*(?:['"][^'"]+['"]\\s*,\\s*)?)*['"]${verb}['"]`).exec(span);
    const npxCall = /['"]npx['"]\s*,\s*\[\s*(?=['"])(?!['"]--no-install['"])/.exec(span);
    if (new RegExp(`(?:\\bnpm|\\$\\(NPM\\))\\s+(?:(?:--[^\\s]+|-[^-\\s][^\\s]*)\\s+(?:[^\\s-]+\\s+)?)*${verb}\\b`).test((DISPLAYED_COMMAND_LINES.get(file) ?? []).reduce((left, shown) => left.replace(shown, '$1'), line))
      || (call && call.index < line.length)
      || (npxCall && npxCall.index < line.length)
      || /(?:^|[;&|"'\s])npx\s+(?!--no-install\b)/.test(line.replace(/command\s+-v\s+npx\b/g, ''))
      ) { if (!VERBATIM_PORT_NPM_STRING_FILES.has(file)) problems.push(`${file}:${i + 1}: unlocked npm resolution`); }
  });
  return problems;
}

export function scannedSources(root) {
  const sources = [];
  const visit = file => {
    if (!fs.existsSync(file)) return;
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file)) {
        if (/^(node_modules|dist|build|\.git|artifacts|archives)$/.test(name) && !file.endsWith('/packages')) continue;
        visit(path.join(file, name));
      }
    } else if (/Makefile$|Dockerfile[^/]*$|package\.json$|\.(?:sh|mk|mjs|ts|ya?ml)$/.test(file)) {
      const relative = path.relative(root, file);
      if (/^scripts\/ci\/ci-lockfile-installs(?:\.test)?\.mjs$/.test(relative)) return;
      sources.push([relative, fs.readFileSync(file, 'utf8')]);
    }
  };
  for (const name of ['Makefile', 'scripts', 'tools', 'packages', 'apps', 'api', 'ui', 'e2e', 'deploy', '.github/workflows', '.security/ci-lockfile-installs.mk']) visit(path.join(root, name));
  for (const name of fs.readdirSync(root).filter(name => /^docker-compose.*\.yml$/.test(name))) visit(path.join(root, name));
  return sources;
}

export function inspect(root) {
  return scannedSources(root).flatMap(([file, source]) => violations(file, source));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = inspect(fileURLToPath(new URL('../../', import.meta.url)));
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
  else console.log('CI installations use committed locks or frozen tarball-consumer inputs');
}
