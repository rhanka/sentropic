import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DIST_SCOPE } from '../fixtures/dist-scope.js';
import { enabled, esbuild, fixtureDir, nodeJson, read } from './helpers.js';

const MESH = 'node_modules/@sentropic/cluster-mesh';

// The archive that would be published, installed by npm in a consumer of its own.
describe.skipIf(!enabled)('packed module scope of dist', () => {
  it('ships dist/package.json with the exact bytes of the build', () => {
    expect(read(join(fixtureDir('bare'), MESH, 'dist/package.json'))).toBe(DIST_SCOPE);
  });

  it('is the nearest package.json of every built file that the package exports', () => {
    const report = nodeJson<{ files: number; other: string[] }>(fixtureDir('bare'), `
      import { readFileSync, realpathSync } from 'node:fs';
      import { findPackageJSON } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const root = realpathSync('${MESH}');
      const { exports } = JSON.parse(readFileSync(root + '/package.json', 'utf8'));
      const files = Object.values(exports).map((entry) => entry.import).filter((file) => file?.startsWith('./dist/'));
      const other = files.filter((file) => findPackageJSON(pathToFileURL(root + file.slice(1))) !== root + '/dist/package.json');
      console.log(JSON.stringify({ files: files.length, other }));
    `);
    expect(report.other).toEqual([]);
    expect(report.files).toBeGreaterThan(300);
  });

  it('still finds the root manifest and the assets of the package from dist', () => {
    const report = nodeJson<{ version: string; instances: { version: string }[]; tools: string[] }>(fixtureDir('bare'), `
      import { readFileSync } from 'node:fs';
      import { H2A_MEMORY_REGISTRY_ENTRY, verifyClusterMeshTopology } from '@sentropic/cluster-mesh';
      import { loadVerifiedStaticMemoryTools } from '@sentropic/cluster-mesh/workstation/local/h2a/registry/memory-provider';
      const tools = await loadVerifiedStaticMemoryTools(H2A_MEMORY_REGISTRY_ENTRY);
      console.log(JSON.stringify({ version: JSON.parse(readFileSync('${MESH}/package.json', 'utf8')).version,
        instances: verifyClusterMeshTopology().instances, tools: tools.map((tool) => tool.name) }));
    `);
    expect(report.instances).toMatchObject([{ version: report.version }]);
    expect(report.tools).toHaveLength(6);
  });

  it('keeps tree shaking: esbuild drops the whole package when nothing of it is used', () => {
    // Without sideEffects in dist/package.json, esbuild keeps about thirty modules here.
    const dir = fixtureDir('latest');
    const entry = join(dir, 'dist-scope-entry.mjs');
    writeFileSync(entry, "import { createClusterMeshPlugin } from '@sentropic/cluster-mesh';\nconsole.log('nothing used');\n");
    const build = esbuild(dir, entry, join(dir, 'dist-scope.mjs'), []);
    expect(build.status, build.stderr).toBe(0);
    const output = read(join(dir, 'dist-scope.mjs'));
    expect(output).toContain('nothing used');
    expect(output).not.toContain(MESH);
  });
});
