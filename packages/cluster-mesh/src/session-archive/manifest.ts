// legacy-adoption-v1 manifest surface (DESIGN-r4-clean sections 4.2-4.3).
export * from './manifest-types.js';
export { assertConsistentDigestPair, excerptMatchesDigest, parseLegacyAdoptionManifest } from './manifest-parse.js';
import { canonicalStringify } from './json.js';
import { parseLegacyAdoptionManifest } from './manifest-parse.js';
import type { LegacyAdoptionManifest } from './manifest-types.js';

/** Canonical manifest serialization; its SHA-256 binds one registration batch. */
export const canonicalLegacyAdoptionManifest = (manifest: LegacyAdoptionManifest): string =>
  canonicalStringify(manifest);

/**
 * Runtime validation of an already-typed manifest (N6, MAJOR 10). TypeScript
 * types are not runtime validation: the exported registration entry points
 * accept a typed value, so a caller can hand them `REMOTE_VERIFIED` evidence,
 * `PROVEN` completeness or duplicated keys. Round-tripping through the
 * canonical text and the closed-schema parser enforces exactly the phase-A
 * rules the file format already has, and returns the normalized manifest.
 */
export const assertValidLegacyAdoptionManifest = (manifest: LegacyAdoptionManifest): LegacyAdoptionManifest =>
  parseLegacyAdoptionManifest(canonicalLegacyAdoptionManifest(manifest));
