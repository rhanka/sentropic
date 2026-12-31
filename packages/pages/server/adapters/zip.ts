import { inflateRawSync } from 'node:zlib';
import { assetMime, InvalidBundle, maxFileBytes, maxFiles, maxReleaseBytes, zipEntriesIssue, type ZipEntry } from '../../core/src/ports/profile.ts';
import type { ReleaseFile, ZipReaderPort } from '../ports.ts';

// Hardened ZIP unpack for release uploads. Every archive is reconciled
// end to end before any file is trusted:
//
// - the end-of-central-directory record anchors the parse;
// - each central directory entry is reconciled with its local file header
//   (name bytes, flags, method, sizes, CRC and byte ranges, including any
//   data descriptor);
// - entry metadata goes through the V0-1 validator (`zipEntriesIssue` in
//   core), which enforces root index.html, the allowlist, size caps, path
//   safety, symlink/encryption rejection and duplicate detection;
// - file data is inflated with `zlib` maxOutputLength against the remaining
//   file/release budget, actual output bytes are counted for stored and
//   deflated entries alike, and CRC-32 is verified per file.
//
// Only methods 0 (stored) and 8 (deflate) are accepted. Header sizes are
// never trusted: the validator caps the declared sizes, the inflator caps
// the real bytes.

export const ZIP_LIMITS = {
  /** Incoming archive cap, matching the HTTP body cap. */
  maxRequestBytes: maxReleaseBytes,
  /** Per-file unpacked cap, mirroring the V0-1 profile. */
  maxFileBytes,
  /** Whole-release unpacked cap. */
  maxReleaseBytes,
  maxFiles,
} as const;

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const DESCRIPTOR_SIG = 0x08074b50;
const ZIP64_MARK = 0xffffffff;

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

const fail = (message: string): never => {
  throw new Error(message);
};

type CentralEntry = {
  name: string;
  nameBytes: Uint8Array;
  method: number;
  flags: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  unixMode: number;
  localOffset: number;
  isDirectory: boolean;
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const decodeName = (bytes: Uint8Array, utf8: boolean): string => {
  if (utf8) {
    try {
      return utf8Decoder.decode(bytes);
    } catch {
      return fail('ZIP entry name is not valid UTF-8.');
    }
  }
  return Buffer.from(bytes).toString('latin1');
};

const readU16 = (view: DataView, offset: number, what: string): number => {
  try {
    return view.getUint16(offset, true);
  } catch {
    return fail(`ZIP archive is truncated in ${what}.`);
  }
};

const readU32 = (view: DataView, offset: number, what: string): number => {
  try {
    return view.getUint32(offset, true);
  } catch {
    return fail(`ZIP archive is truncated in ${what}.`);
  }
};

const checkSig = (view: DataView, offset: number, sig: number, what: string): void => {
  if (offset + 4 > view.byteLength || view.getUint32(offset, true) !== sig) {
    fail(`ZIP archive has a bad ${what} signature.`);
  }
};

const parseEntries = (bytes: Uint8Array): CentralEntry[] => {
  if (bytes.length > ZIP_LIMITS.maxRequestBytes) fail('ZIP upload exceeds 64 MiB.');
  if (bytes.length < 22) fail('Not a ZIP archive.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let eocd = -1;
  const floor = Math.max(0, bytes.length - 22 - 65535);
  for (let pos = bytes.length - 22; pos >= floor; pos -= 1) {
    if (view.getUint32(pos, true) !== EOCD_SIG) continue;
    if (readU16(view, pos + 20, 'end of central directory') === bytes.length - (pos + 22)) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) fail('ZIP archive is missing its end of central directory.');
  if (readU16(view, eocd + 4, 'end of central directory') !== 0 ||
    readU16(view, eocd + 6, 'end of central directory') !== 0) {
    fail('Multi-disk ZIP archives are not supported.');
  }
  const diskRecords = readU16(view, eocd + 8, 'end of central directory');
  const totalRecords = readU16(view, eocd + 10, 'end of central directory');
  if (diskRecords !== totalRecords) fail('Multi-disk ZIP archives are not supported.');
  if (totalRecords === 0xffff) fail('ZIP64 archives are not supported.');
  const cdSize = readU32(view, eocd + 12, 'end of central directory');
  const cdOffset = readU32(view, eocd + 16, 'end of central directory');
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocd) fail('ZIP central directory size exceeds its bounds.');

  const entries: CentralEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalRecords; i += 1) {
    if (cursor + 46 > cdEnd) fail('ZIP central directory size disagrees with its entries.');
    checkSig(view, cursor, CENTRAL_SIG, 'central directory entry');
    const flags = readU16(view, cursor + 8, 'central directory');
    const method = readU16(view, cursor + 10, 'central directory');
    const crc = readU32(view, cursor + 16, 'central directory');
    const compSize = readU32(view, cursor + 20, 'central directory');
    const uncompSize = readU32(view, cursor + 24, 'central directory');
    const nameLen = readU16(view, cursor + 28, 'central directory');
    const extraLen = readU16(view, cursor + 30, 'central directory');
    const commentLen = readU16(view, cursor + 32, 'central directory');
    const diskStart = readU16(view, cursor + 34, 'central directory');
    const extAttrs = readU32(view, cursor + 38, 'central directory');
    const localOffset = readU32(view, cursor + 42, 'central directory');
    if (diskStart !== 0) fail('Multi-disk ZIP archives are not supported.');
    if (compSize === ZIP64_MARK || uncompSize === ZIP64_MARK || localOffset === ZIP64_MARK) {
      fail('ZIP64 archives are not supported.');
    }
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    cursor = nameEnd + extraLen + commentLen;
    if (cursor > cdEnd) fail('ZIP central directory size disagrees with its entries.');
    const nameBytes = bytes.subarray(nameStart, nameEnd);
    const name = decodeName(nameBytes, (flags & 0x800) !== 0);
    const fileType = (extAttrs >>> 16) & 0o170000;
    const trailingSlash = name.endsWith('/');
    entries.push({
      name,
      nameBytes,
      method,
      flags,
      crc,
      compSize,
      uncompSize,
      unixMode: extAttrs >>> 16,
      localOffset,
      isDirectory: fileType === 0o040000 || trailingSlash,
    });
  }
  if (cursor !== cdEnd) fail('ZIP central directory size disagrees with its entries.');

  // Reconcile every central entry with its local file header.
  const ranges: Array<[number, number]> = [];
  for (const entry of entries) {
    const base = entry.localOffset;
    if (base + 30 > cdOffset) fail(`ZIP local header for ${entry.name || '(empty)'} is out of range.`);
    checkSig(view, base, LOCAL_SIG, `local header for ${entry.name || '(empty)'}`);
    const localFlags = readU16(view, base + 6, 'local header');
    const localMethod = readU16(view, base + 8, 'local header');
    const localCrc = readU32(view, base + 14, 'local header');
    const localComp = readU32(view, base + 18, 'local header');
    const localUncomp = readU32(view, base + 22, 'local header');
    const localNameLen = readU16(view, base + 26, 'local header');
    const localExtraLen = readU16(view, base + 28, 'local header');
    if (localMethod !== entry.method) {
      fail(`ZIP central directory and local header disagree on the method for ${entry.name}.`);
    }
    if (localNameLen !== entry.nameBytes.length) {
      fail(`ZIP central directory and local header disagree on the name for ${entry.name}.`);
    }
    const localName = bytes.subarray(base + 30, base + 30 + localNameLen);
    let same = localName.length === entry.nameBytes.length;
    for (let i = 0; same && i < localName.length; i += 1) same = localName[i] === entry.nameBytes[i];
    if (!same) fail(`ZIP central directory and local header disagree on the name for ${entry.name}.`);
    const dataStart = base + 30 + localNameLen + localExtraLen;
    if (dataStart > cdOffset) fail(`ZIP local header for ${entry.name} is out of range.`);
    if (entry.compSize > cdOffset - dataStart) {
      fail(`ZIP entry ${entry.name} runs into the central directory.`);
    }
    const hasDescriptor = (entry.flags & 0x08) !== 0 || (localFlags & 0x08) !== 0;
    if (entry.flags !== localFlags && ((entry.flags ^ localFlags) & ~0x08) !== 0) {
      fail(`ZIP central directory and local header disagree on the flags for ${entry.name}.`);
    }
    let dataEnd = dataStart + entry.compSize;
    if (hasDescriptor) {
      if (dataEnd + 12 > cdOffset) fail(`ZIP entry ${entry.name} has a truncated data descriptor.`);
      let cursorDesc = dataEnd;
      if (view.getUint32(cursorDesc, true) === DESCRIPTOR_SIG) cursorDesc += 4;
      dataEnd = cursorDesc + 12;
      if (dataEnd > cdOffset) fail(`ZIP entry ${entry.name} has a truncated data descriptor.`);
      const descCrc = view.getUint32(cursorDesc, true);
      const descComp = view.getUint32(cursorDesc + 4, true);
      const descUncomp = view.getUint32(cursorDesc + 8, true);
      if (descCrc !== entry.crc || descComp !== entry.compSize || descUncomp !== entry.uncompSize) {
        fail(`ZIP data descriptor disagrees with the central directory for ${entry.name}.`);
      }
      entry.crc = descCrc;
    } else if (localCrc !== entry.crc || localComp !== entry.compSize || localUncomp !== entry.uncompSize) {
      fail(`ZIP central directory and local header disagree on the sizes for ${entry.name}.`);
    }
    if (dataStart < dataEnd) ranges.push([dataStart, dataEnd]);
    entry.localOffset = dataStart;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i][0] < ranges[i - 1][1]) fail('ZIP entries overlap.');
  }
  return entries;
};

/** Validate one archive and return its release files. Never trusts header sizes. */
export function createZipReader(): ZipReaderPort {
  return {
    async read(bytes: Uint8Array): Promise<ReleaseFile[]> {
      const entries = parseEntries(bytes);
      const metadata: ZipEntry[] = entries.map((entry) => ({
        path: entry.name,
        size: entry.uncompSize,
        unixMode: entry.unixMode,
        encrypted: (entry.flags & 0x01) !== 0,
      }));
      const profileError = zipEntriesIssue(metadata);
      if (profileError) throw new InvalidBundle(profileError);
      for (const entry of entries) {
        if (entry.isDirectory) {
          if (entry.compSize !== 0 || entry.uncompSize !== 0 || entry.method !== 0) {
            fail(`ZIP directory ${entry.name} must be empty and stored.`);
          }
        } else if (entry.method !== 0 && entry.method !== 8) {
          fail(`Unsupported ZIP compression method ${entry.method} for ${entry.name}.`);
        }
      }
      const files: ReleaseFile[] = [];
      let remaining = ZIP_LIMITS.maxReleaseBytes;
      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const cap = Math.min(ZIP_LIMITS.maxFileBytes, remaining);
        const raw = bytes.subarray(entry.localOffset, entry.localOffset + entry.compSize);
        let data: Uint8Array;
        if (entry.method === 0) {
          if (raw.length !== entry.uncompSize) fail(`ZIP stored entry ${entry.name} has a corrupt size.`);
          if (raw.length > cap) fail(`ZIP entry ${entry.name} exceeds its unpacked budget.`);
          data = raw.slice();
        } else {
          try {
            data = inflateRawSync(raw, { maxOutputLength: cap });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
              const message = `ZIP entry ${entry.name} exceeds its unpacked budget.`;
              throw new InvalidBundle(cap === maxFileBytes
                ? { reason: 'file-size', path: entry.name, message }
                : { reason: 'total-size', path: null, message });
            }
            throw new InvalidBundle({ reason: 'file-content', path: entry.name, message: 'ZIP file data could not be inflated.' });
          }
          if (data.length !== entry.uncompSize) {
            fail(`ZIP deflated entry ${entry.name} has a corrupt size.`);
          }
        }
        if (crc32(data) !== entry.crc) throw new InvalidBundle({ reason: 'file-content', path: entry.name, message: `ZIP entry ${entry.name} failed its CRC-32 check.` });
        remaining -= data.length;
        if (remaining < 0) fail('Release exceeds its 64 MiB unpacked budget.');
        const basename = entry.name.slice(entry.name.lastIndexOf('/') + 1);
        files.push({ path: entry.name, mime: assetMime(basename), size: data.length, bytes: data });
      }
      return files;
    },
  };
}
