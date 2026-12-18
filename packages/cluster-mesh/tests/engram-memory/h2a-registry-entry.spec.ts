// MEM-C1 round 2: the registry entry the central registers. An h2a lock pins its
// digest, so every fact in it is checked against the thing it describes.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MEMORY_CONNECTOR_ID, MEMORY_PROVIDER_ID, MEMORY_TOOLS } from '@sentropic/mcp-platform/memory';
import { expect, it } from 'vitest';
import { H2A_MEMORY_REGISTRY_ENTRY as entry } from '../../src/index.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';

const file = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');

it('publishedEntryPinsThePackageAndItsToolManifest', () => {
  const { name, version, files } = JSON.parse(file('package.json')) as { name: string; version: string; files: string[] };
  expect(entry).toMatchObject({ format: 'sentropic.registry-entry/v1', contractVersion: '1.1.4', kind: 'mcp', id: MEMORY_PROVIDER_ID,
    entryVersion: '1.0.0', publisher: { packageName: name, packageVersion: version }, mcp: { connectorIds: [MEMORY_CONNECTOR_ID] } });
  const [asset, ...others] = entry.assets;
  expect(others).toEqual([]);
  expect(asset!.path).toBe(entry.mcp.manifestAsset);
  expect(files, 'the asset ships with the package').toContain(asset!.path.split('/')[0]);
  const manifest = file(asset!.path);
  expect(JSON.parse(manifest)).toEqual({ providerId: MEMORY_PROVIDER_ID, version: entry.entryVersion,
    tools: MEMORY_TOOLS.map((tool) => ({ name: tool.name, inputSchemaSha256: sha256(canonicalizeMemoryJcs(tool.inputSchema)),
      outputSchemaSha256: sha256(canonicalizeMemoryJcs(tool.outputSchema)) })) });
  expect(asset!.sha256).toBe(sha256(manifest));
});
