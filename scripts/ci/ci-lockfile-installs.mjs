// Fail closed on install commands that can escape a committed dependency graph.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function violations(file, source) {
  // Single dedicated authoring boundary (replaces the maintenance-targets,
  // l5-snapshot and lock-authoring exemptions): that module refuses CI,
  // requires --write-locks and enforces --package-lock-only/--ignore-scripts.
  if (file === 'scripts/ci/lock-authoring.mjs') return [];
  source = source.replace(/\\\r?\n/g, ' ');
  const lines = source.split('\n');
  const problems = [];
  lines.forEach((line, i) => {
    if (/^\s*(#|\/\/|\*)/.test(line)) return;
    if (/^\s*(?:it|test)\(['"]/.test(line) || /problems\.push\(`npm install failed/.test(line)) return;
    if (file.startsWith('.github/workflows/') && /\bmake\b[^\n]*\b(?:install-(?:ui|api)(?:-dev)?|lock-(?:api|root|e2e|idp-web|ci-tools)|memory-l5-toolchain-snapshot|chat-migration-lockfiles)\b/.test(line)) {
      problems.push(`${file}:${i + 1}: dependency lock authoring is forbidden in CI`);
    }
    const span = lines.slice(i, i + 8).join('\n');
    const verb = '(?:install|i|add|exec|x)';
    const call = new RegExp(`['"]npm['"]\\s*,\\s*\\[\\s*(?:(?:['"]--[^'"]+['"]|['"]-[^-'"][^'"]*['"])\\s*,\\s*(?:['"][^'"]+['"]\\s*,\\s*)?)*['"]${verb}['"]`).exec(span);
    const npxCall = /['"]npx['"]\s*,\s*\[\s*(?=['"])(?!['"]--no-install['"])/.exec(span);
    if (new RegExp(`(?:\\bnpm|\\$\\(NPM\\))\\s+(?:(?:--[^\\s]+|-[^-\\s][^\\s]*)\\s+(?:[^\\s-]+\\s+)?)*${verb}\\b`).test(line)
      || (call && call.index < line.length)
      || (npxCall && npxCall.index < line.length)
      || /(?:^|[;&|"'\s])npx\s+(?!--no-install\b)/.test(line.replace(/command\s+-v\s+npx\b/g, ''))) problems.push(`${file}:${i + 1}: unlocked npm resolution`);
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
