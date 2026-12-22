/**
 * dist/package.json, the module scope of the built files (0.48.3): its bytes,
 * the build that writes it, and what must hold because the nearest package.json
 * of a built file has no name, no exports and no imports any more.
 * The packed archive is checked in tests/packaging/dist-module-scope.spec.ts.
 */
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findOwningPackageDir } from '../../src/modules/resolution.js';
import { inspectTopology } from '../../src/modules/topology.js';
import { PackageTree } from '../fixtures/package-tree.js';
import { DIST_SCOPE } from '../fixtures/dist-scope.js';

const { distScopeText, writeDistScope } = (await import('../../scripts/dist-scope.mjs')) as unknown as {
  distScopeText: (manifest: { sideEffects: readonly string[] }) => string;
  writeDistScope: (packageRoot: string) => string;
};
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  name: string; imports?: unknown; files: string[]; scripts: Record<string, string>; sideEffects: string[];
};

let tree: PackageTree;
beforeEach(() => { tree = new PackageTree(); });
afterEach(() => tree.cleanup());

describe('dist module scope', () => {
  it('has fixed bytes, which repeat the root sideEffects of dist', () => {
    expect(distScopeText(manifest)).toBe(DIST_SCOPE);
    const scope = JSON.parse(DIST_SCOPE) as { type: string; sideEffects: string[] };
    expect(Object.keys(scope)).toEqual(['type', 'sideEffects']);
    expect(scope.type).toBe('module');
    expect(scope.sideEffects.map((path) => path.replace('./', './dist/')))
      .toEqual(manifest.sideEffects.filter((path) => !path.startsWith('./ui/')));
  });

  it('is written by the build after tsc, and again before every pack', () => {
    expect(manifest.scripts.build).toBe('tsc -p tsconfig.json && node scripts/dist-scope.mjs');
    expect(manifest.scripts.prepack).toBe('node scripts/dist-scope.mjs');
    expect(manifest.files).toContain('dist');
  });

  it('is written once: a second build does not touch the file, even where dist is read-only', () => {
    tree.write(join(tree.root, 'package.json'), readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    mkdirSync(join(tree.root, 'dist'));
    const file = writeDistScope(tree.root);
    expect(file).toBe(join(tree.root, 'dist/package.json'));
    expect(readFileSync(file, 'utf8')).toBe(DIST_SCOPE);
    const written = statSync(file, { bigint: true });
    chmodSync(file, 0o444);
    writeDistScope(tree.root);
    expect(statSync(file, { bigint: true }).mtimeNs).toBe(written.mtimeNs);
    chmodSync(file, 0o644);
    writeFileSync(file, '{}');
    writeDistScope(tree.root);
    expect(readFileSync(file, 'utf8')).toBe(DIST_SCOPE);
  });

  it('breaks no import: no source file refers to this package by its name, or to a "#" name', () => {
    expect(manifest.imports).toBeUndefined();
    const own = (name: string): boolean => name.startsWith('#') || name === manifest.name || name.startsWith(`${manifest.name}/`);
    // `resolve(...)`: import.meta.resolve, require.resolve and a createRequire(...).resolve.
    const resolved = /\bresolve\(\s*(["'`])([^"'`]+)\1/gu;
    const sources = readdirSync(join(packageRoot, 'src'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|js|mjs)$/u.test(entry.name)).map((entry) => join(entry.parentPath, entry.name));
    expect(sources.length).toBeGreaterThan(500);
    const found = sources.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      const names = [...ts.preProcessFile(text, true, true).importedFiles.map((item) => item.fileName),
        ...[...text.matchAll(resolved)].map((match) => match[2]!)];
      return names.filter(own).map((name) => `${file.slice(packageRoot.length + 1)}: ${name}`);
    });
    expect(found).toEqual([]);
  });

  it('does not hide the root manifest from the topology guard', () => {
    const dir = tree.install('app', { name: manifest.name, version: '9.9.9' });
    const modules = tree.dir(`app/node_modules/${manifest.name}/dist/modules`);
    tree.write(join(dir, 'dist/package.json'), DIST_SCOPE);
    expect(findOwningPackageDir(modules, manifest.name)).toBe(dir);
    const report = inspectTopology({ anchorDir: modules, strict: false,
      instances: [{ token: Symbol('one'), moduleUrl: pathToFileURL(join(modules, 'topology.js')).href }] });
    expect(report.instances).toEqual([{ path: dir, version: '9.9.9' }]);
  });
});
