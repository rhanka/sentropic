// G0 contract vectors: pinned digest, per-section mutation sensitivity,
// profile pins, JCS/NFC determinism and u64 boundaries. Every mutation of
// the registered manifest must change the digest; production never
// recomputes a new identity on import.

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MEMORY_NEUTRAL_CONTRACT, MEMORY_NEUTRAL_HANDLE_METHODS, MEMORY_NEUTRAL_TRANSACTION_METHODS,
} from '../../src/engram-memory/neutral-contract.js';
import {
  MEMORY_CONTRACT_DIGEST,
  MEMORY_PINNED_PROFILES,
  checkMemoryContractDigest,
  memoryContractManifest,
  memoryDescriptorDigest,
} from '../../src/engram-memory/manifest.js';
import {
  MemoryCanonicalJsonError,
  canonicalizeMemoryJcs,
  compareU64,
  isCanonicalU64,
  maxU64,
  memoryLexicalTombstone,
  memoryZeroHash,
  nextU64,
} from '../../src/engram-memory/codec.js';

const PINNED_CONTRACT_DIGEST = 'sha256:56225f52c736ecc90ffe25dca7fee7cce144f75bf43bed4c7ab5190b79dd3cd9';

const PINNED_PROFILE_DIGESTS = [
  'sha256:b693758035bee0eb761fc66ba67a236f2aa54eaf59039ef6bf8ffd0bb2f5308a',
  'sha256:f350fedc006fdc88b52cae455d1cc444d4093f00530a8a5b0c3cfc0438ce21c7',
  'sha256:e29e434809bbec10d4985f6dedfe40ff10982c3007e11a0f4f25fdb0ece478a2',
  'sha256:cb3217cabdac9a70312840988e8cbe2bd9a8d0c715facf9d97bd93f829e3078b',
  'sha256:5a283271de303a77028e0f16f220a58238526122774adfb36f6926aaa9f4dbee',
  'sha256:80e3ed819f0b8aa30f035417faf5835323a7b8cad447c060f6d6819089ecbc09',
];

describe('memory contract digest pinning', () => {
  it('should pin the co-signed contract digest literal', () => {
    expect(MEMORY_CONTRACT_DIGEST).toBe(PINNED_CONTRACT_DIGEST);
  });

  it('should recompute the pinned digest from the manifest', () => {
    expect(memoryDescriptorDigest(memoryContractManifest())).toBe(PINNED_CONTRACT_DIGEST);
    expect(() => checkMemoryContractDigest()).not.toThrow();
  });

  it('should change the digest on every manifest section mutation', () => {
    const sections: Array<[string, (manifest: Record<string, unknown>) => void]> = [
      ['contractVersion', (manifest) => { manifest['contractVersion'] = 'memory-binding-v2'; }],
      ['schemaVersions', (manifest) => { (manifest['schemaVersions'] as string[]).push('memory-journal-2'); }],
      ['requiredProfiles', (manifest) => { (manifest['requiredProfiles'] as string[]).pop(); }],
      ['optionalProfiles', (manifest) => { manifest['optionalProfiles'] = []; }],
      ['chainKinds', (manifest) => { (manifest['chainKinds'] as string[]).push('extra-chain'); }],
      ['queryNames', (manifest) => { (manifest['queryNames'] as string[]).pop(); }],
      ['boundaries', (manifest) => { manifest['boundaries'] = ['scope-root']; }],
      ['pageLimits', (manifest) => { manifest['pageLimits'] = { maxRecords: 2000, maxEncodedBytes: 1 }; }],
      ['profileClaims', (manifest) => { (manifest['profileClaims'] as unknown[]).pop(); }],
      ['codecs', (manifest) => { (manifest['codecs'] as string[]).push('extra-codec'); }],
      ['keys', (manifest) => { (manifest['keys'] as string[]).pop(); }],
      ['keyFormats', (manifest) => { (manifest['keyFormats'] as string[]).pop(); }],
      ['kinds', (manifest) => { (manifest['kinds'] as Record<string, unknown>)['records'] = {}; }],
      ['policies', (manifest) => { (manifest['policies'] as string[]).pop(); }],
      ['assets', (manifest) => { (manifest['assets'] as Record<string, unknown>)['additive'] = []; }],
    ];
    for (const [section, mutate] of sections) {
      const manifest = memoryContractManifest();
      mutate(manifest);
      expect(memoryDescriptorDigest(manifest), `mutation in ${section} must change the digest`).not.toBe(
        MEMORY_CONTRACT_DIGEST,
      );
    }
  });

  it('should refuse a tampered manifest through the deterministic check', () => {
    const manifest = memoryContractManifest();
    manifest['contractVersion'] = 'memory-binding-v2';
    expect(() => checkMemoryContractDigest(manifest)).toThrow();
  });

  it('should pin all six profile digests in order', () => {
    expect(MEMORY_PINNED_PROFILES.map((claim) => claim.digest)).toEqual(PINNED_PROFILE_DIGESTS);
    expect(MEMORY_PINNED_PROFILES.map((claim) => claim.version)).toEqual(['1', '1', '1', '1', '1', '1']);
  });
});

describe('memory canonical JSON vectors', () => {
  it('should sort keys and normalize NFD to NFC', () => {
    expect(canonicalizeMemoryJcs({ b: 1, a: 'é'.normalize('NFD') })).toBe('{"a":"é","b":1}');
  });

  it('should reject NFC normalization collisions', () => {
    const colliding: Record<string, number> = {};
    colliding['é'] = 1;
    colliding['é'.normalize('NFD')] = 2;
    expect(() => canonicalizeMemoryJcs(colliding)).toThrow(MemoryCanonicalJsonError);
  });

  it('should reject unpaired surrogates, -0, non-finite and unsafe integers', () => {
    expect(() => canonicalizeMemoryJcs('')).not.toThrow();
    expect(() => canonicalizeMemoryJcs(-0)).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs(String.fromCharCode(0xd800) + 'x')).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs(String.fromCharCode(0xdc00))).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs(String.fromCharCode(0xd800))).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs({ [String.fromCharCode(0xd800)]: 1 })).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs(Number.POSITIVE_INFINITY)).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs(9007199254740993)).toThrow(MemoryCanonicalJsonError);
    const tagged: unknown[] = [1];
    (tagged as Record<string, unknown>)['extra'] = true;
    expect(() => canonicalizeMemoryJcs(tagged)).toThrow(MemoryCanonicalJsonError);
  });

  it('should preserve the __proto__ key as an own property without collision', () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"x":1}}');
    expect(canonicalizeMemoryJcs(parsed)).toBe('{"__proto__":{"x":1}}');
    expect(canonicalizeMemoryJcs(parsed)).not.toBe(canonicalizeMemoryJcs({}));
  });

  it('should reject sparse arrays instead of emitting invalid JSON', () => {
    expect(() => canonicalizeMemoryJcs(new Array(1))).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs(new Array(2))).toThrow(MemoryCanonicalJsonError);
    expect(() => canonicalizeMemoryJcs([,])).toThrow(MemoryCanonicalJsonError);
  });

  it('should pin tombstone and zero-hash encodings', () => {
    expect(memoryLexicalTombstone()).toEqual({ format: 'utf8', data: 'null' });
    expect(memoryZeroHash()).toBe(`sha256:${'0'.repeat(64)}`);
  });
});

describe('memory canonical u64 vectors', () => {
  it('should accept decimal transport without Number round-trips', () => {
    expect(isCanonicalU64('0')).toBe(true);
    expect(isCanonicalU64('9007199254740991')).toBe(true);
    expect(isCanonicalU64('9007199254740992')).toBe(true);
    expect(isCanonicalU64('18446744073709551615')).toBe(true);
    expect(isCanonicalU64('18446744073709551616')).toBe(false);
    expect(isCanonicalU64('01')).toBe(false);
    expect(isCanonicalU64('')).toBe(false);
    expect(isCanonicalU64(9007199254740991)).toBe(false);
  });

  it('should order and succeed across 2^53 and 2^63 with exact exhaustion', () => {
    expect(compareU64('9007199254740991', '9007199254740992')).toBe(-1);
    expect(compareU64('9223372036854775807', '9223372036854775808')).toBe(-1);
    expect(nextU64('9007199254740991')).toBe('9007199254740992');
    expect(nextU64('18446744073709551614')).toBe('18446744073709551615');
    expect(nextU64('18446744073709551615')).toBeUndefined();
    expect(maxU64()).toBe('18446744073709551615');
  });
});

describe('memory semantic assets', () => {
  it('should bind the packaged manifest bytes to the pinned digest', async () => {
    const asset = JSON.parse(
      await readFile(new URL('../../assets/storage/engram-memory/contract-manifest.json', import.meta.url), 'utf8'),
    ) as { contractDigest: string; canonicalManifest: string; canonicalManifestSha256: string };
    expect(asset.contractDigest).toBe(PINNED_CONTRACT_DIGEST);
    expect(asset.canonicalManifest).toBe(canonicalizeMemoryJcs(memoryContractManifest()));
    expect(Buffer.byteLength(asset.canonicalManifest)).toBe(3990);
    expect(asset.canonicalManifestSha256).toBe('726dea02bc7d8ae54fcd0be726a37a3d09df35f93637c293ef8e78c616965368');
    expect(createHash('sha256').update(asset.canonicalManifest).digest('hex')).toBe(asset.canonicalManifestSha256);
  });

  it('should record the neutral profile claims in the equivalence receipt', async () => {
    const equivalence = JSON.parse(
      await readFile(new URL('../../assets/storage/engram-memory/equivalence.json', import.meta.url), 'utf8'),
    ) as { contractDigest: string; neutralClaims: unknown };
    expect(equivalence.contractDigest).toBe(PINNED_CONTRACT_DIGEST);
    expect(equivalence.neutralClaims).toEqual(MEMORY_PINNED_PROFILES.map((claim) => ({ ...claim })));
  });
});

describe('C6 additive asset freeze', () => {
  const asset = async (name: string) => JSON.parse(await readFile(
    new URL(`../../assets/storage/engram-memory/${name}.json`, import.meta.url), 'utf8',
  ));

  it('should keep the C6 identity separate from both existing semantic identities', async () => {
    const inventory = await asset('neutral-asset-inventory');
    expect(MEMORY_NEUTRAL_CONTRACT).toMatchObject({
      name: 'engram-memory-neutral-contract', version: '1.0.0',
      declaration: 'contracts/engram-memory-neutral-contract-v1.d.ts',
      contractVersion: 'memory-binding-v1', contractDigest: PINNED_CONTRACT_DIGEST,
    });
    expect(inventory.asset).toMatchObject({
      name: MEMORY_NEUTRAL_CONTRACT.name, version: MEMORY_NEUTRAL_CONTRACT.version,
      declarationSha256: '34881e8c5df8bcf911de5773366bb74fb639c976a9bf99892e1b6060d1fa3308',
      status: 'standalone candidate bytes bound; producer ACK pending',
    });
    expect(inventory.declarationDesign.handleMethods).toEqual(MEMORY_NEUTRAL_HANDLE_METHODS);
    expect(inventory.declarationDesign.boundMethods).toEqual(MEMORY_NEUTRAL_HANDLE_METHODS);
    expect(inventory.declarationDesign.transactionMethods).toEqual(MEMORY_NEUTRAL_TRANSACTION_METHODS);
    expect(inventory.additiveMapping.map((entry: { manifestIndex: number }) => entry.manifestIndex))
      .toEqual(memoryContractManifest().assets.additive.map((_, index) => index));
    expect(inventory.constraints.grantOperations).toEqual(['read', 'write']);
    expect(inventory.constraints.u64.maximum).toBe('18446744073709551615');
    expect(memoryDescriptorDigest(memoryContractManifest())).toBe(PINNED_CONTRACT_DIGEST);
  });

  it('should bind the reconciliation to the exact installed declaration bytes', async () => {
    const receipt = await asset('neutral-equivalence');
    // This immutable receipt names 0.21.3. Inspect its explicit archived peer,
    // independently of the 0.22.0 candidate used by the MCP qualification.
    const entry = import.meta.resolve('engram-substrate-receipt/memory-substrate');
    const metadata = JSON.parse(await readFile(new URL('../package.json', entry), 'utf8'));
    const declaration = await readFile(new URL('memory-substrate.d.ts', entry));
    expect(metadata.version).toBe(receipt.installedTarget.version);
    expect(metadata.version).toBe(MEMORY_NEUTRAL_CONTRACT.engramVersion);
    expect(createHash('sha256').update(declaration).digest('hex'))
      .toBe(receipt.installedTarget.declarationSha256);
    for (const [file, digest] of Object.entries(receipt.installedTarget.closureSha256)) {
      expect(createHash('sha256').update(await readFile(new URL(file, entry))).digest('hex')).toBe(digest);
    }
    expect(receipt.semanticMapping.moduleDigest).toBe(PINNED_CONTRACT_DIGEST);
    expect(receipt.semanticMapping.genericIdentity).toEqual(MEMORY_NEUTRAL_CONTRACT.genericContract);
    expect(receipt.status.emittedBytes).toBe('final bytes pending');
    expect(receipt.status.runtimeProfileEquivalence).toBe('equivalence pending');
    expect(receipt.status.gaps2and3).toEqual(['source-gap', 'unverified']);
  });
});
