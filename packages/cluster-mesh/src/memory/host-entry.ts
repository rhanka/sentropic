// MEM-C1 round 2: the registry entry of the memory provider, as an h2a central
// registers and locks it. Its one asset pins the tool schemas this package was
// released with; a release moves `packageVersion` with package.json.

/** The `sentropic.registry-entry/v1` descriptor of the one memory provider. */
export interface H2AMemoryRegistryEntryV1 {
  readonly format: 'sentropic.registry-entry/v1';
  readonly contractVersion: string;
  readonly kind: 'mcp';
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly entryVersion: string;
  readonly publisher: { readonly packageName: string; readonly packageVersion: string };
  readonly compatibility: {
    readonly entryContract: string;
    readonly packages: { readonly name: string; readonly range: string }[];
    readonly schemaProfiles: string[];
    readonly requiredHostFeatures: string[];
    readonly optionalHostFeatures: string[];
  };
  readonly parameters: { readonly schemaVersion: string; readonly schema: unknown; readonly defaults: unknown };
  readonly bindings: { readonly key: string; readonly contract: string; readonly required: boolean }[];
  readonly assets: { readonly role: string; readonly path: string; readonly mediaType: string; readonly sha256: string }[];
  readonly mcp: {
    readonly manifestAsset: string;
    readonly connectorIds: string[];
    readonly transportProfiles: { readonly id: string; readonly mode: string; readonly protocolVersions: string[]; readonly requiredHostFeatures: string[] }[];
    readonly protocolVersions: string[];
  };
}

const WIRE_PROFILE = 'sentropic.engram.memory-wire/v1';
const PROTOCOL = '2025-06-18';
const MANIFEST = 'contracts/memory-mcp.manifest.json';

const frozen = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
};

export const H2A_MEMORY_REGISTRY_ENTRY: H2AMemoryRegistryEntryV1 = frozen({
  format: 'sentropic.registry-entry/v1', contractVersion: '1.1.4', kind: 'mcp', id: 'sentropic.engram.memory',
  name: 'Sentropic memory', description: 'Governed workspace memory tools over the durable Engram store of the host.',
  entryVersion: '1.0.0', publisher: { packageName: '@sentropic/cluster-mesh', packageVersion: '0.30.26' },
  compatibility: { entryContract: '1.1.4', packages: [], schemaProfiles: [WIRE_PROFILE], requiredHostFeatures: [], optionalHostFeatures: [] },
  parameters: {
    schemaVersion: '1.0.0', defaults: { mode: 'embedded-local' },
    schema: { type: 'object', additionalProperties: false, required: ['mode', 'hostBindingRef'], properties: {
      mode: { const: 'embedded-local' },
      hostBindingRef: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-z0-9][a-z0-9._-]*$' },
    } },
  },
  bindings: [],
  assets: [{ role: 'manifest', path: MANIFEST, mediaType: 'application/json', sha256: 'fd64a409bd08f7db89ff0c9efa366de41a31113c52a9866d5b10dca1043c8565' }],
  mcp: {
    manifestAsset: MANIFEST, connectorIds: ['engram-memory'], protocolVersions: [PROTOCOL],
    transportProfiles: [{ id: WIRE_PROFILE, mode: 'in-process', protocolVersions: [PROTOCOL], requiredHostFeatures: [] }],
  },
});
