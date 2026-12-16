#!/usr/bin/env node
// Assert that a package resolves to the expected version from every given
// package location AND that every location resolves to the same installed
// copy. Review N1/N8: the oauth-verify/mcp-auth gates link a sibling package
// into node_modules, so a rival-installation import could otherwise satisfy the
// build while the selected version was never used.
//
// The entry point comes from Node's own resolver (createRequire, i.e. the same
// lookup order the runtime uses), and the installed directory is the realpath
// of that entry — a symlink is therefore reported as the installation it points
// at, never as itself.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [name, expected, ...locations] = process.argv.slice(2);
if (!name || !expected || locations.length === 0) {
  throw new Error('usage: resolved-installation.mjs <package> <expected-version> <location>...');
}

function installationOf(entry) {
  const canonical = fs.realpathSync(entry);
  let directory = path.dirname(canonical);
  for (;;) {
    const candidate = path.join(directory, 'package.json');
    if (fs.existsSync(candidate)) {
      const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (manifest.name === name) return { version: manifest.version, directory };
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`${name} package.json not found above ${canonical}`);
    directory = parent;
  }
}

const installations = new Map();
for (const location of locations) {
  const entry = createRequire(path.join(path.resolve(location), 'package.json')).resolve(name);
  const { version, directory } = installationOf(entry);
  console.log(`${name} ${version} @ ${location} -> ${entry}`);
  if (version !== expected) {
    throw new Error(`${name} must resolve to ${expected} from ${location}, resolved ${version}`);
  }
  installations.set(directory, [...(installations.get(directory) ?? []), location]);
}
if (installations.size !== 1) {
  throw new Error(`${name} must be one installation, found ${installations.size}:\n`
    + [...installations.keys()].join('\n'));
}
const [directory, consumers] = [...installations][0];
console.log(`${name} ${expected} @ ${directory} serves ${consumers.join(', ')}`);
