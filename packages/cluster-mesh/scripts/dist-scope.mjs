// Writes dist/package.json, the module scope of the built files.
//
// Node reads the nearest package.json again for each import link, to find the
// module format of the imported file. The root one has the whole exports map
// (about 70 KB), so a program that loads many files of this package reads tens
// of megabytes and keeps them until the next collection. With this small file,
// Node stops at dist/.
//
// Bundlers also read `sideEffects` from the nearest package.json, so the list
// of the root manifest is repeated here for dist/, with paths relative to it.
// The file has no name and no version: code that looks for the package by name
// goes on to the root manifest.
//
// Runs after tsc in `build`, and in `prepack`, so that every archive has it.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = './dist/';

/** The exact bytes of dist/package.json for a root manifest. */
export function distScopeText(manifest) {
  const sideEffects = manifest.sideEffects.filter((path) => path.startsWith(DIST)).map((path) => `./${path.slice(DIST.length)}`);
  return JSON.stringify({ type: 'module', sideEffects });
}

/** Writes the file, or leaves it alone when it is right already: some lanes pack from a read-only mount. */
export function writeDistScope(packageRoot) {
  const text = distScopeText(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')));
  const file = join(packageRoot, 'dist', 'package.json');
  if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
  return file;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  writeDistScope(join(dirname(fileURLToPath(import.meta.url)), '..'));
}
