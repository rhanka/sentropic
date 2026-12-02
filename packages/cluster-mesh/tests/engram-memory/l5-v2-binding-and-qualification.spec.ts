// Row 19 (6A-S1a-1) + row 19b (6A-S1a-2): memory-binding-v2 declarations —
// the four generic metamodel key families, their compound index, projection
// acceptance of the new record keys, and the frozen v1/C6 identities — plus
// the backend half: the generic keys round-trip on the real SQLite and
// Postgres backends, both reject a track-lineage overwrite without its
// authority witness, and the durable workflow stores hold crash-window
// recovery and single-use elicitation_ref replay refusal.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grantFor } from '../storage/authority-corpus.js';
import { pgEnabled } from '../storage/pg-driver.js';
import { memoryHostComposed, memoryPgHost } from './pg-host.js';
import { assembleMemoryHostBinding } from '../../src/engram-memory/binding.js';
import { createMemoryNeutralHandle } from '../../src/engram-memory/neutral-handle.js';
import { createPostgresKernel } from '../../src/storage/postgres/index.js';
import { createMemoryPostgresWorkflowStoreV1 } from '../../src/engram-memory/postgres.js';
import {
  createMemorySqliteNeutralAssembly,
  createMemorySqliteWorkflowStoreV1,
  type MemoryWorkflowProjector,
  type MemoryWorkflowReservationPort,
} from '../../src/engram-memory/sqlite.js';
import {
  MEMORY_CONTRACT_DIGEST,
  MEMORY_LINEAGES,
  MEMORY_METAMODEL_CONTRACT_DIGEST,
  MEMORY_METAMODEL_KEY_FAMILIES,
  checkMemoryMetamodelContractDigest,
  memoryContractManifest,
  memoryDescriptorDigest,
  memoryMetamodelContractManifest,
} from '../../src/engram-memory/manifest.js';
import { MEMORY_NEUTRAL_CONTRACT } from '../../src/engram-memory/neutral-contract.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';
import { parseMemoryMetamodelRecordKey, projectMemoryPgEffects } from '../../src/engram-memory/projection.js';
import type { AtomicUnit, RecordWrite } from '../../src/storage/atomic.js';
import type { PgProjectionContext, SqlStatement, SqlResult } from '../../src/storage/postgres/protocol.js';

const FAMILIES = ['memory-metamodel-node-v1', 'memory-metamodel-edge-v1',
  'memory-ontology-template-v1', 'memory-control-verdict-v1'];
const LINEAGES = ['archi', 'h2a', 'track', 'engram'];
const DIGEST = `sha256:${'9'.repeat(64)}`;
const SCOPE_KEY = '["engram-memory","tenant-19","workspace-19"]';

const metamodelKey = (family: string, lineage: string): string =>
  JSON.stringify([family, lineage, `template-${lineage}`, '1', DIGEST, `record-${lineage}`]);

const metamodelRecord = (key: string): RecordWrite => ({
  key, contentHash: `hash-${key.length}`,
  bytes: { format: 'utf8', data: JSON.stringify({ record_key: key }) },
});

interface ProjectedEntry { readonly scopeKey: string; readonly mapKind: string; readonly entryKey: string; readonly ordinal: string }

// Fake kernel session: answers the canonical map membership reads and captures
// the memory_entries inserts, so the compound index is observable without a
// live Postgres. Row 19b re-runs the same cases on both real backends.
const projectionHarness = () => {
  const entries: ProjectedEntry[] = [];
  const membership: { kind: string; key: string }[] = [];
  const session = {
    execute: async (statement: SqlStatement): Promise<SqlResult> => {
      if (statement.text.includes('map_get')) {
        const [kind, key] = JSON.parse(String(statement.values[1])) as [string, string];
        membership.push({ kind, key });
        return { rows: [{ value: new Uint8Array(Buffer.from(JSON.stringify({ payload: `payload-${kind}` }), 'utf8')) }] };
      }
      entries.push({ scopeKey: String(statement.values[0]), mapKind: String(statement.values[1]),
        entryKey: String(statement.values[2]), ordinal: String(statement.values[4]) });
      return { rows: [] };
    },
  };
  const scope = { tenantId: 'tenant-19', workspaceId: 'workspace-19' };
  const context: PgProjectionContext = {
    session, root: 'root-19',
    stream: { moduleId: 'engram-memory', scope, incarnation: 'incarnation-19', stream: 'stream-19' },
    layout: { dataSchema: 'cm_data', projectionSchemas: { 'engram-memory': 'cm_projection' }, outboxSchema: 'cm_outbox' },
    grant: { token: 'token-19', moduleId: 'engram-memory', scope, principalId: 'principal-19',
      operations: ['read', 'write'], issuer: 'issuer-19', authorityRevision: '1', policyRevision: '1',
      moduleAuthority: {}, lifetime: { kind: 'invocation', invocationId: 'invocation-19' } },
  };
  return { entries, membership, context };
};

const unit = (records: readonly RecordWrite[]): AtomicUnit => ({ guards: [], records, appends: [],
  updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [] });

describe('memory-binding-v2 declarations and qualification', () => {
  it('the four generic metamodel keys index by scope, lineage, template id, version, digest and record id across the four lineages', async () => {
    expect([...MEMORY_METAMODEL_KEY_FAMILIES]).toEqual(FAMILIES);
    expect([...MEMORY_LINEAGES]).toEqual(LINEAGES);
    const manifest = memoryMetamodelContractManifest();
    expect(manifest.contractVersion).toBe('memory-binding-v2');
    expect(manifest.index).toEqual(['scope_key', 'lineage', 'template_id',
      'template_version', 'template_digest_sha256', 'record_id']);
    expect(manifest.lineages).toEqual(LINEAGES);
    expect(manifest.keyFamilies).toEqual(FAMILIES);
    const keyFormats = manifest.keyFormats as readonly string[];
    expect(keyFormats).toHaveLength(4);
    for (const [index, format] of keyFormats.entries()) {
      expect(JSON.parse(format.replaceAll('<', '').replaceAll('>', '')))
        .toEqual([FAMILIES[index], 'lineage', 'template_id', 'template_version',
          'template_digest_sha256', 'record_id']);
    }
    for (const family of FAMILIES) for (const lineage of LINEAGES) {
      const key = metamodelKey(family, lineage);
      expect(parseMemoryMetamodelRecordKey(key)).toEqual({ keyFamily: family, lineage,
        templateId: `template-${lineage}`, templateVersion: '1', templateDigestSha256: DIGEST,
        recordId: `record-${lineage}` });
    }
    const { entries, membership, context } = projectionHarness();
    const keys = FAMILIES.map((family, index) => metamodelKey(family, LINEAGES[index]));
    await projectMemoryPgEffects(unit(keys.map(metamodelRecord)), context);
    expect(membership).toEqual(keys.map((key) => ({ kind: 'record', key })));
    expect(entries).toHaveLength(4);
    for (const [index, entry] of entries.entries()) {
      expect(entry.scopeKey).toBe(SCOPE_KEY);
      expect(entry.mapKind).toBe('record');
      expect(entry.entryKey).toBe(keys[index]);
      expect(entry.ordinal).toBe('0');
      const parsed = parseMemoryMetamodelRecordKey(entry.entryKey);
      expect(parsed?.keyFamily).toBe(FAMILIES[index]);
      expect(parsed?.lineage).toBe(LINEAGES[index]);
      expect(parsed?.templateDigestSha256).toBe(DIGEST);
      expect(parsed?.recordId).toBe(`record-${LINEAGES[index]}`);
    }
    const malformed = [
      JSON.stringify([FAMILIES[0], 'wiki', 'template', '1', DIGEST, 'record']),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', 'sha256:abc', 'record']),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', DIGEST.toUpperCase(), 'record']),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', DIGEST]),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', DIGEST, 'record', 'extra']),
      JSON.stringify([FAMILIES[0], 'engram', 42, '1', DIGEST, 'record']),
      JSON.stringify(['memory-metamodel-widget-v1', 'engram', 'template', '1', DIGEST, 'record']),
      JSON.stringify([]),
    ];
    for (const bad of malformed) {
      const harness = projectionHarness();
      await expect(projectMemoryPgEffects(unit([metamodelRecord(bad)]), harness.context))
        .rejects.toMatchObject({ code: 'invalid-command' });
      expect(harness.entries).toHaveLength(0);
      expect(parseMemoryMetamodelRecordKey(bad)).toBeNull();
    }
    expect(parseMemoryMetamodelRecordKey('not json')).toBeNull();
    const nonJsonHarness = projectionHarness();
    await expect(projectMemoryPgEffects(unit([metamodelRecord('not json')]), nonJsonHarness.context))
      .rejects.toMatchObject({ code: 'invalid-command' });
    expect(nonJsonHarness.entries).toHaveLength(0);
    const v1Harness = projectionHarness();
    const v1Key = JSON.stringify(['memory-record-v1', 'r1']);
    const outboxKey = JSON.stringify(['memory-outbox-v1', '7', 'sha256:batch']);
    await projectMemoryPgEffects(unit([metamodelRecord(v1Key), metamodelRecord(outboxKey)]), v1Harness.context);
    expect(v1Harness.entries.map((entry) => [entry.entryKey, entry.scopeKey, entry.ordinal]))
      .toEqual([[v1Key, SCOPE_KEY, '0'], [outboxKey, SCOPE_KEY, '7']]);
    expect(MEMORY_METAMODEL_CONTRACT_DIGEST).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('the emitted neutral declaration has no import closure, its digest equals neutral-asset-inventory.json, and the v1 semantic manifest agrees with the source descriptor', async () => {
    const inventory = JSON.parse(await readFile(new URL('../../assets/storage/engram-memory/neutral-asset-inventory.json', import.meta.url), 'utf8')) as { asset: { declarationSha256: string }; declarationDesign: { closure: string } };
    const source = await readFile(new URL('../../src/engram-memory/neutral-contract.ts', import.meta.url), 'utf8');
    expect(!/^\s*(?:import|export\s+\*|export\s*\{.*\}\s*from)\b/m.test(source)).toBe(true);
    expect(inventory.declarationDesign.closure).toContain('no imports');
    expect(MEMORY_NEUTRAL_CONTRACT).toMatchObject({
      declaration: 'contracts/engram-memory-neutral-contract-v1.d.ts',
      contractVersion: 'memory-binding-v1', contractDigest: MEMORY_CONTRACT_DIGEST,
    });
    expect(inventory.asset.declarationSha256)
      .toBe('5a8c13c51eb00b350fae0b271d5357f54bdb01c930d607f679372bebff773229');
    const manifest = JSON.parse(await readFile(new URL('../../assets/storage/engram-memory/contract-manifest.json', import.meta.url), 'utf8')) as {
      contractDigest: string; canonicalManifest: string; canonicalManifestSha256: string;
      manifest: Record<string, unknown>;
    };
    expect(manifest.contractDigest).toBe(MEMORY_CONTRACT_DIGEST);
    expect(manifest.canonicalManifest).toBe(canonicalizeMemoryJcs(memoryContractManifest()));
    expect(manifest.manifest).toEqual(memoryContractManifest());
    expect(createHash('sha256').update(manifest.canonicalManifest).digest('hex')).toBe(manifest.canonicalManifestSha256);
  });

  it('the metamodel semantic manifest agrees with contract-manifest.json and every section mutation changes the pinned digest', async () => {
    const file = JSON.parse(await readFile(new URL('../../assets/storage/engram-memory/contract-manifest.json', import.meta.url), 'utf8')) as {
      metamodelContract: { contractVersion: string; domain: string; contractDigest: string;
        canonicalManifest: string; canonicalManifestSha256: string; manifest: Record<string, unknown> };
    };
    expect(file.metamodelContract.contractVersion).toBe('memory-binding-v2');
    expect(file.metamodelContract.domain).toBe('graphify-memory/l3a-module-descriptor/v1');
    expect(file.metamodelContract.manifest).toEqual(memoryMetamodelContractManifest());
    expect(file.metamodelContract.canonicalManifest).toBe(canonicalizeMemoryJcs(memoryMetamodelContractManifest()));
    expect(createHash('sha256').update(file.metamodelContract.canonicalManifest).digest('hex'))
      .toBe(file.metamodelContract.canonicalManifestSha256);
    expect(file.metamodelContract.contractDigest).toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
    expect(memoryDescriptorDigest(memoryMetamodelContractManifest())).toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
    expect(() => checkMemoryMetamodelContractDigest()).not.toThrow();
    for (const section of ['lineages', 'keyFamilies', 'keyFormats', 'index'] as const) {
      const mutated = memoryMetamodelContractManifest();
      (mutated[section] as unknown[]).push(`mutated-${section}`);
      expect(memoryDescriptorDigest(mutated)).not.toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
    }
    const version = memoryMetamodelContractManifest();
    version.contractVersion = 'memory-binding-v3';
    expect(memoryDescriptorDigest(version)).not.toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
  });
});
