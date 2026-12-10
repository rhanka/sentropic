// legacy-adoption-v1 manifest surface (DESIGN-r4-clean sections 4.2-4.3).
export * from './manifest-types.js';
export { parseLegacyAdoptionManifest } from './manifest-parse.js';
import { canonicalStringify } from './json.js';
import type { LegacyAdoptionManifest } from './manifest-types.js';

/** Canonical manifest serialization; its SHA-256 binds one registration batch. */
export const canonicalLegacyAdoptionManifest = (manifest: LegacyAdoptionManifest): string =>
  canonicalStringify(manifest);
