// plan/10 row 25 (6A-S3, source S6A:752): the legacy former-name memory port and
// its shadow adapter are retired from cluster-mesh; MemoryReplicationPort stays
// until Spec 6B. The proof is static plus export-surface: no former-name memory
// name survives under packages/cluster-mesh or api, and the memory replication
// seam is declared, re-exported and still gated.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import * as clusterMesh from '../../src/index.js';

const SPEC_FILE = fileURLToPath(import.meta.url);
const TESTS_DIR = dirname(SPEC_FILE);
const PACKAGE_DIR = resolve(TESTS_DIR, '..', '..');
const REPO_ROOT = resolve(PACKAGE_DIR, '..', '..');
const MEMORY_SOURCE = resolve(PACKAGE_DIR, 'src/memory.ts');
// The retired name is spelled in two parts so this guard stays free of the
// retired word itself while still scanning for it exactly.
const FORMER_NAME = 'Graphif' + 'y';
const RETIRED_ADAPTER_SPEC = resolve(PACKAGE_DIR, `tests/${FORMER_NAME.toLowerCase()}-memory-adapter.spec.ts`);
const CLUSTER_MESH_ROOTS = [resolve(PACKAGE_DIR, 'src'), resolve(PACKAGE_DIR, 'tests')];
const API_ROOTS = [resolve(REPO_ROOT, 'api/src'), resolve(REPO_ROOT, 'api/tests')];

// Unanchored on purpose: a leading `\b` only matched names that start with the
// former name followed by Memory, so the prefixed symbols the port also exposed
// went unscanned. Every identifier that *contains* the retired substring must
// be caught.
const RETIRED_NAMES: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: `H2a${FORMER_NAME}MemoryPort`, pattern: new RegExp(`H2a${FORMER_NAME}MemoryPort`) },
  { label: `${FORMER_NAME}Memory*`, pattern: new RegExp(`${FORMER_NAME}Memory`) },
];

// The patterns are themselves checked against the retired symbol shapes, prefixed
// forms included: an anchored pattern would let every one of them through.
const RETIRED_NAME_SAMPLES = [
  `H2a${FORMER_NAME}MemoryPort`,
  `create${FORMER_NAME}MemoryAdapter`,
  `is${FORMER_NAME}MemoryProviderCompatible`,
];

const SOURCE_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs'];

const listSources = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...listSources(abs));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      out.push(abs);
    }
  }
  return out;
};

// This spec names the retired symbols on purpose; it is the only file the scan skips.
const offenders = (files: readonly string[]): string[] => files
  .filter((file) => file !== SPEC_FILE)
  .flatMap((file) => {
    const source = readFileSync(file, 'utf8');
    const hits = RETIRED_NAMES.filter(({ pattern }) => pattern.test(source)).map(({ label }) => label);
    return hits.length > 0 ? [`${file.slice(REPO_ROOT.length + 1)} (${hits.join(', ')})`] : [];
  });

it(`H2a${FORMER_NAME}MemoryPort and every ${FORMER_NAME}Memory name are absent from cluster-mesh and api, and MemoryReplicationPort is intact`, async () => {
  const clusterMeshSources = CLUSTER_MESH_ROOTS.flatMap((root) => listSources(root));
  const apiSources = API_ROOTS.flatMap((root) => listSources(root));
  const memorySource = readFileSync(MEMORY_SOURCE, 'utf8');

  // An absence is only a proof if the scan reaches the tree it claims to cover: a
  // mis-rooted walk would make every expectation below vacuously true.
  expect(clusterMeshSources).toContain(MEMORY_SOURCE);
  expect(clusterMeshSources).toContain(resolve(PACKAGE_DIR, 'tests/memory/r12-access-and-degraded.spec.ts'));
  expect(clusterMeshSources.length).toBeGreaterThan(500);
  expect(apiSources).toContain(resolve(REPO_ROOT, 'api/tests/api/cluster-mesh-memory.test.ts'));
  expect(apiSources.length).toBeGreaterThan(1000);

  // Same proof for the patterns themselves: an anchored name would let every
  // prefixed retired symbol pass unnoticed.
  for (const name of RETIRED_NAME_SAMPLES) {
    expect(RETIRED_NAMES.some(({ pattern }) => pattern.test(name)), name).toBe(true);
  }

  expect(offenders(clusterMeshSources)).toEqual([]);
  expect(offenders(apiSources)).toEqual([]);

  // The adapter's own spec goes with the port it proved.
  expect(existsSync(RETIRED_ADAPTER_SPEC)).toBe(false);

  // The public barrel of the published package carries no former name any more.
  expect(Object.keys(clusterMesh).filter((name) => new RegExp(FORMER_NAME).test(name))).toEqual([]);

  // MemoryReplicationPort (src/mesh.ts:3) survives the removal until Spec 6B.
  expect(memorySource).toMatch(/export interface MemoryReplicationPort\b/);
  expect(memorySource).toMatch(/export function createGatedMemoryReplication\(\): MemoryReplicationPort\b/);
  expect(readFileSync(resolve(PACKAGE_DIR, 'src/index.ts'), 'utf8')).toContain("export * from './memory.js';");
  expect(readFileSync(resolve(PACKAGE_DIR, 'src/mesh.ts'), 'utf8'))
    .toContain("import { createGatedMemoryReplication, type MemoryReplicationPort } from './memory.js';");

  const port = clusterMesh.createGatedMemoryReplication();
  expect(Object.keys(port).sort()).toEqual(['purge', 'replicate']);
  const reference = {} as unknown as Parameters<typeof port.replicate>[0];
  for (const call of [() => port.replicate(reference), () => port.purge(reference)]) {
    await expect(call()).rejects.toMatchObject({
      name: 'CapabilityGatedError',
      code: 'capability_gated',
      capability: 'memory_replication',
    });
  }
});
