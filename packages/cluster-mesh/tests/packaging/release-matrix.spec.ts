import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { artifactsCompatible, enabled, expectedSource, fixtureDir, nodeJson, read, siblingIndex, trainVersion } from './helpers.js';

const pinned: Record<string, string> = { '@sentropic/llm-mesh': trainVersion('llm-mesh'), '@sentropic/llm-gateway': trainVersion('llm-gateway') };

const tupleOf = (name: string): Record<string, string> => Object.fromEntries(
  read(join(fixtureDir(name), 'tuple.txt')).trim().split('\n').map((line) => {
    const at = line.lastIndexOf('@');
    return [line.slice(0, at), line.slice(at + 1)];
  }));

const PREFLIGHT = (mode: 'service' | 'session' | 'both') => `
  import { createClusterMeshModules, verifyClusterMeshTopology } from '@sentropic/cluster-mesh';
  import { createGatewayNamespaceModule } from '@sentropic/cluster-mesh/compose/gateway';
  import { loadGatewayAuth } from '@sentropic/cluster-mesh/loaders/gateway/auth';
  import { loadGatewayAuthHono } from '@sentropic/cluster-mesh/loaders/gateway/auth-hono';
  import { createGatewayRouter, stubGatewayConfig } from '@sentropic/cluster-mesh/gateway';
  const modules = createClusterMeshModules();
  const out = { topology: verifyClusterMeshTopology({ require: ['llm-mesh', 'gateway'] }).instances.length };
  if (${JSON.stringify(mode)} !== 'session') out.service = typeof (await loadGatewayAuth(modules)).ServiceAuthVerifyToken;
  if (${JSON.stringify(mode)} !== 'service') {
    out.session = typeof (await loadGatewayAuthHono(modules)).AuthHonoVerifyToken;
    const namespace = await createGatewayNamespaceModule(modules, {
      enabled: true, authMode: 'session', createRouter: () => createGatewayRouter({ config: stubGatewayConfig }),
    });
    out.namespace = { namespace: namespace.namespace, enabled: namespace.enabled };
  }
  console.log(JSON.stringify(out));`;

describe.skipIf(!enabled)('packed release matrix', () => {
  it('should install the contracts archive pinned by the selected lock', () => {
    const key = 'node_modules/@sentropic/contracts';
    const committed = JSON.parse(read(join(fixtureDir('selected'), 'committed-lock.json'))).packages[key];
    const fixtures = expectedSource(siblingIndex(), '@sentropic/contracts', committed.version) === 'sibling'
      ? ['bare', 'selected', 'latest', 'mcp-consumer'] : ['selected'];
    for (const fixture of fixtures) {
      const installed = JSON.parse(read(join(fixtureDir(fixture), 'package-lock.json'))).packages[key];
      expect(installed, fixture).toMatchObject({ version: committed.version, integrity: committed.integrity });
    }
  });

  it('should preserve the selected lockfile tuple except for the packed artifacts candidate', () => {
    const lock = JSON.parse(readFileSync(join(fixtureDir('selected'), 'committed-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>;
    };
    const tuple = tupleOf('selected');
    const siblings = siblingIndex();
    for (const [name, version] of Object.entries(tuple)) {
      if (version === 'absent' || name === '@sentropic/artifacts') continue;
      if (expectedSource(siblings, name, version) === 'sibling') continue;
      expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(version);
    }
    expect(tuple).toMatchObject({
      ...pinned, '@sentropic/mcp-auth': trainVersion('mcp-auth'),
      '@sentropic/oauth-verify': trainVersion('oauth-verify'), jose: '5.10.0', hono: '4.13.17',
      '@sentropic/auth-hono': trainVersion('auth-hono'), '@sentropic/mcp-platform': trainVersion('mcp-platform'),
    });
  });

  it.skipIf(!artifactsCompatible)('should install the exact artifacts candidate bytes in every consumer that selects it', () => {
    for (const fixture of ['selected', 'latest', 'artifacts-consumer']) {
      const dir = fixtureDir(fixture);
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const spec = pkg.dependencies['@sentropic/artifacts'] as string;
      expect(spec, fixture).toMatch(/^file:/u);
      const integrity = `sha512-${createHash('sha512').update(readFileSync(spec.slice(5))).digest('base64')}`;
      const installedLock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      expect(installedLock.packages['node_modules/@sentropic/artifacts'], fixture).toMatchObject({
        version: trainVersion('artifacts'), integrity,
      });
      expect(tupleOf(fixture)['@sentropic/artifacts'], fixture).toBe(trainVersion('artifacts'));
    }
  });

  it('should source each train package from a verified sibling archive or, for unpublished workspace versions, the local pack', () => {
    const index = siblingIndex();
    const localPackDir = fixtureDir('src');
    for (const fixture of ['selected', 'selected-session', 'latest', 'src/separate-runtime']) {
      const lines = read(join(fixtureDir(fixture), 'sources.txt')).trim().split('\n').map((line) => line.split(' '));
      expect(lines.map(([name]) => name).sort(), fixture).toEqual(['@sentropic/llm-gateway', '@sentropic/llm-mesh']);
      for (const [name, kind, spec] of lines) {
        if (kind === 'sibling' && spec!.startsWith(`${localPackDir}/`)
          && spec === `${localPackDir}/sentropic-${name!.split('/')[1]}-${pinned[name!]!}.tgz`) {
          // Locally packed workspace train package while unpublished: no receipt covers it, so the
          // siblings index still reports the registry — the local pack is the intended source.
          expect(expectedSource(index, name!, pinned[name!]!), `${fixture} ${name}`).toBe('registry');
          continue;
        }
        expect(kind, `${fixture} ${name}`).toBe(expectedSource(index, name!, pinned[name!]!));
        if (kind === 'sibling') expect(spec, name).toMatch(new RegExp(`/sentropic-${name!.split('/')[1]}-${pinned[name!]}\\.tgz$`, 'u'));
        else if (fixture !== 'latest') expect(spec, name).toBe(pinned[name!]);
      }
    }
  });

  it('should pass session-mode preflight with the public auth-hono tarball', () => {
    expect(tupleOf('selected-session')).toMatchObject({ '@sentropic/auth-hono': '0.15.0', '@sentropic/mcp-auth': 'absent' });
    expect(nodeJson(fixtureDir('selected-session'), PREFLIGHT('session'))).toEqual({
      topology: 1, session: 'function', namespace: { namespace: '/gw', enabled: true },
    });
  });

  it('should qualify the latest versions inside every declared peer range', () => {
    const tuple = tupleOf('latest');
    for (const name of ['@sentropic/llm-mesh', '@sentropic/llm-gateway', '@sentropic/mcp-auth', '@sentropic/auth-hono', 'jose']) {
      expect(tuple[name], name).not.toBe('absent');
    }
    expect(nodeJson(fixtureDir('latest'), PREFLIGHT('both'))).toEqual({
      topology: 1, service: 'function', session: 'function', namespace: { namespace: '/gw', enabled: true },
    });
  });
});
