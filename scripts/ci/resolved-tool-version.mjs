#!/usr/bin/env node
// Assert that a package resolves to the expected version from every given
// package location, using Node's own lookup order (nearest node_modules first).
// The oauth-verify/mcp-auth gates use it because a linked sibling package would
// otherwise satisfy its import from an ambient root install: the matrix would
// pass without proving the selected version. Prints the resolved location so a
// fallback is visible in the gate log.
import fs from 'node:fs';
import path from 'node:path';

const [name, expected, ...locations] = process.argv.slice(2);
if (!name || !expected || locations.length === 0) {
  throw new Error('usage: resolved-tool-version.mjs <package> <expected-version> <location>...');
}

function locate(pkg, from) {
  let directory = path.resolve(from);
  for (;;) {
    const candidate = path.join(directory, 'node_modules', pkg, 'package.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

const wrong = [];
for (const location of locations) {
  const manifest = locate(name, location);
  const version = manifest && JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
  console.log(`${name} ${version ?? 'unresolved'} @ ${location}${manifest ? ` (${path.relative(location, manifest)})` : ''}`);
  if (version !== expected) wrong.push(`${location}: ${version ?? 'unresolved'} != ${expected}`);
}
if (wrong.length > 0) throw new Error(`${name} must resolve to ${expected} from every location:\n${wrong.join('\n')}`);
