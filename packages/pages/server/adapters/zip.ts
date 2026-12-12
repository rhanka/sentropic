import { maxFileBytes } from '../../core/src/ports/profile.ts';

// Shared ZIP constants and CRC-32 for the staged publication path (M4 wiring,
// design r2 §4.5). Archive ingestion itself lives in zip-yauzl.ts: the
// archive is staged remotely and read by random access over the pinned
// version, entries stream into staging, and no whole-archive or
// whole-entry buffer — and no synchronous inflate — remains on any path.

export const ZIP_LIMITS = {
  /** Incoming archive cap, matching the HTTP body cap. */
  maxRequestBytes: 16 * 1024 * 1024,
  /** Per-file unpacked cap, mirroring the V0-1 profile. */
  maxFileBytes,
  /** Whole-release unpacked cap. */
  maxReleaseBytes: 16 * 1024 * 1024,
  maxFiles: 120,
} as const;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (ISO 3309) of the given bytes, as an unsigned 32-bit number. */
export const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** Incremental CRC-32, so a streamed entry is reconciled without being held. */
export function createCrc32(): { update(bytes: Uint8Array): void; digest(): number } {
  let crc = 0xffffffff;
  return {
    update(bytes: Uint8Array): void {
      for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    },
    digest(): number {
      return (crc ^ 0xffffffff) >>> 0;
    },
  };
}
