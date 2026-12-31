/**
 * L-5e — installed artifacts tuple (spec-v8 §9 5e): in the packaging
 * fixture the candidate plus the candidate mcp-platform and artifacts
 * tarballs form a coherent tuple — mesh declares the artifacts peer
 * (optional, 0.2.0 contract range), the installed artifacts candidate
 * satisfies both declared ranges (mesh peer, artifacts→platform peer),
 * and the leaf loads the provider definition through the real module
 * registry only when selected. Source-manifest coherence runs in every
 * lane; the installed proof needs the prepared fixture.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { satisfiesRange } from '../../src/modules/semver.js';
import { ARTIFACTS_PACKAGE, ARTIFACTS_RANGE, MCP_PLATFORM_RANGE, PROVIDER_CATALOG } from '../../src/modules/catalog.js';
import { artifactsCompatible, enabled, fixtureDir, nodeJson, trainVersion } from './helpers.js';

interface Pkg {
  version: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  exports?: Record<string, unknown>;
}

const manifest = (path: string): Pkg => JSON.parse(readFileSync(path, 'utf8')) as Pkg;
const sourceManifest = manifest(new URL('../../package.json', import.meta.url).pathname);

describe('artifacts source tuple coherence', () => {
  it('should provide a reproducible make target for the llm-mesh 0.19.2 entry probe', () => {
    const command = readFileSync(new URL('./llm0192.mk', import.meta.url), 'utf8');
    expect(command).toContain('qualify-llm0192: build-cluster-mesh');
    expect(command).toContain('@sentropic/llm-mesh@0.19.2');
    expect(command).not.toContain('/tmp/861-L7');
  });

  it('declares the optional artifacts peer once, in the candidate range', () => {
    expect(sourceManifest.peerDependencies?.[ARTIFACTS_PACKAGE]).toBe(ARTIFACTS_RANGE);
    expect(ARTIFACTS_RANGE).toBe('>=0.2.0 <0.3.0');
    expect(sourceManifest.peerDependenciesMeta?.[ARTIFACTS_PACKAGE]).toEqual({ optional: true });
    expect(sourceManifest.dependencies?.['@sentropic/mcp-platform']).toBe(MCP_PLATFORM_RANGE);
    expect(sourceManifest.peerDependencies?.['@sentropic/mcp-platform']).toBeUndefined();
    expect(sourceManifest.peerDependenciesMeta?.['@sentropic/mcp-platform']).toBeUndefined();
    expect(sourceManifest.exports?.['./mcp/artifacts']).toBeDefined();
    expect(sourceManifest.exports?.['./mcp/web-pages']).toBeUndefined();
    expect(artifactsCompatible, 'artifacts must accept the candidate platform').toBe(true);
  });

  it('keeps the module catalog descriptor identical to the declared peer', () => {
    const descriptor = PROVIDER_CATALOG['mcp/artifacts'];
    expect(descriptor.packageName).toBe(ARTIFACTS_PACKAGE);
    expect(descriptor.range).toBe(sourceManifest.peerDependencies?.[ARTIFACTS_PACKAGE]);
    expect(descriptor.subpath).toBe('./mcp');
    expect(descriptor.requiredMembers).toContain('createArtifactsRegistryDefinition');
    expect(descriptor.meshCoherence).toBe(false);
  });

  it('pins the selected artifacts release archive in the consumer lock', () => {
    // Before publication, prepare.sh verifies and installs these exact sibling bytes.
    const fixture = manifest(new URL('./fixtures/selected/package.json', import.meta.url).pathname);
    const version = fixture.dependencies?.[ARTIFACTS_PACKAGE];
    const lock = JSON.parse(readFileSync(new URL('./fixtures/selected/package-lock.json', import.meta.url), 'utf8'));
    expect(lock.packages['node_modules/@sentropic/artifacts']).toMatchObject({
      version,
      resolved: `https://registry.npmjs.org/@sentropic/artifacts/-/artifacts-${version}.tgz`,
      integrity: 'sha512-wGtKBf6da1oaOeBVUwyTpIox7eQwSU5erfXr17fIEPOskPDlr4z7jMqq/0YVEF7O7ouXdoNe81iT+1JqRT0lzw==',
    });
  });

  it('should accept a rebuilt cluster-mesh candidate without pinning local archive bytes', () => {
    const lock = JSON.parse(readFileSync(new URL('./fixtures/selected/package-lock.json', import.meta.url), 'utf8'));
    const candidate = lock.packages['node_modules/@sentropic/cluster-mesh'];
    expect(candidate.version).toBe(sourceManifest.version);
    expect(candidate.resolved).toBe(`file:../sentropic-cluster-mesh-${sourceManifest.version}.tgz`);
    expect(candidate).not.toHaveProperty('integrity');
  });
});

describe.skipIf(!enabled || !artifactsCompatible)('installed compatible artifacts tuple', () => {
  // Installed manifest of a package inside the artifacts consumer tree.
  const consumerManifest = (name: string): Pkg => manifest(join(
    fixtureDir('artifacts-consumer'), 'node_modules', ...name.split('/'), 'package.json',
  ));

  it('installs the artifacts candidate inside both declared ranges', () => {
    // prepare.sh always installs this consumer from the packed tarballs: the
    // dependency specs stay `file:` (never rewritten to the registry).
    const deps = manifest(join(fixtureDir('artifacts-consumer'), 'package.json')).dependencies ?? {};
    expect(Object.keys(deps).sort()).toEqual(['@sentropic/artifacts', '@sentropic/cluster-mesh', '@sentropic/contracts']);
    for (const name of ['@sentropic/cluster-mesh', ARTIFACTS_PACKAGE]) {
      expect(deps[name], name).toMatch(/^file:/u);
    }
    const mesh = consumerManifest('@sentropic/cluster-mesh');
    expect(mesh.peerDependencies?.[ARTIFACTS_PACKAGE]).toBe(ARTIFACTS_RANGE);
    const artifacts = consumerManifest(ARTIFACTS_PACKAGE);
    expect(artifacts.version).toBe(trainVersion('artifacts'));
    expect(satisfiesRange(artifacts.version, ARTIFACTS_RANGE)).toBe(true);
    expect(artifacts.peerDependenciesMeta?.['@sentropic/mcp-platform']).toEqual({ optional: true });
    const platform = consumerManifest('@sentropic/mcp-platform');
    expect(satisfiesRange(platform.version, MCP_PLATFORM_RANGE)).toBe(true);
    expect(satisfiesRange(platform.version, artifacts.peerDependencies?.['@sentropic/mcp-platform'] ?? '')).toBe(true);
  });

  it('leaves artifacts uninstalled in the plain mcp consumer', () => {
    expect(() =>
      manifest(join(fixtureDir('mcp-consumer'), 'node_modules', '@sentropic', 'artifacts', 'package.json')),
    ).toThrow();
  });

  it('imports the artifacts leaf and refuses the previous provider, module and export', () => {
    const result = nodeJson(fixtureDir('artifacts-consumer'), `
      import assert from 'node:assert/strict';
      import { createClusterMeshModules } from '@sentropic/cluster-mesh';
      import { createArtifactsBuiltin } from '@sentropic/cluster-mesh/mcp/artifacts';
      import { createMcpRegistry } from '@sentropic/cluster-mesh/mcp/registry';
      import * as artifacts from '@sentropic/artifacts/mcp';
      import { computeManifestDigest } from '@sentropic/mcp-platform/tool-configuration';
      const modules = createClusterMeshModules();
      const profile = artifacts.compileArtifactsProfile(artifacts.RADAR_ARTIFACTS_PROFILE);
      const builtin = createArtifactsBuiltin({
        modules, definition: { profile,
          app: { profileDigest: profile.profileDigest, selectedCapabilities: profile.selectedCapabilities,
            execute: async () => { throw new Error('unexpected dispatch'); } },
          createInvocation: () => { throw new Error('unexpected invocation'); } },
      });
      const facade = createMcpRegistry({ modules, builtins: [builtin] });
      assert.throws(() => facade.select(['sentropic.web-pages']), /unknown provider/);
      assert.throws(() => facade.configure('sentropic.web-pages', {}), /unknown provider/);
      facade.select(['sentropic.artifacts']);
      facade.configure('sentropic.artifacts', {});
      const definition = await builtin.load();
      const compiled = await facade.compile({ bindings: {}, compatibility: {
        'sentropic.artifacts': { manifestDigest: computeManifestDigest(definition.manifest) },
      } });
      assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
      for (const name of profile.selectedCapabilities) {
        assert.equal(compiled.registry.resolveTool(name)?.providerId, 'sentropic.artifacts');
      }
      await assert.rejects(import('@sentropic/cluster-mesh/mcp/web-pages'),
        { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
      await assert.rejects(modules.load('mcp/web-pages'), { reason: 'source_unavailable' });
      assert.equal(Object.keys(artifacts).some((name) => /WEB_PAGES|WebPages/.test(name)), false);
      for (const name of artifacts.ARTIFACTS_TOOL_NAMES.filter(name => !profile.selectedCapabilities.includes(name))) {
        assert.equal(compiled.registry.resolveTool(name), undefined);
      }
      console.log(JSON.stringify({ providerId: builtin.providerId, tools: profile.selectedCapabilities }));
    `);
    expect(result.providerId).toBe('sentropic.artifacts');
    expect(result.tools).toEqual(['artifacts_ensure', 'artifacts_publish', 'artifacts_list', 'artifacts_get']);
  });
});
