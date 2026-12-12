/**
 * M4 — ZIP random access through `yauzl` over version-pinned ranges (design r2 §4.5).
 *
 * The archive never lands on local storage, so `yauzl` is handed a random-access
 * reader whose only capability is a range on the captured version. The reader is
 * the one method the design asks for; the central directory and the local headers
 * stay inside the library rather than being hand-rolled.
 *
 * Entries are decompressed one at a time and streamed to the caller, so neither
 * the archive nor a decompressed entry is assembled. The V0-1 entry policy and
 * every existing limit keep applying: the compressed-archive cap is checked
 * before any range, the entry count and metadata go through `zipEntriesError`,
 * and each streamed entry is reconciled with the central directory — exact
 * length and CRC-32 — before its bytes are trusted.
 */

import { Readable } from 'node:stream';
import { fromRandomAccessReaderPromise, RandomAccessReader, type Entry, type ZipFile } from 'yauzl';
import { assetMime, zipEntriesError, type ZipEntry } from '../../core/src/ports/profile.ts';
import { ZIP_LIMITS, createCrc32 } from './zip.ts';
import type { ArchiveSource } from './zip-source.ts';

/** Entry metadata the caller sees; the bytes arrive separately, as a stream. */
export type ArchiveEntryInfo = {
  path: string;
  mime: string;
  /** Uncompressed size taken from the central directory. */
  declaredSize: number;
  crc32: number;
};

/** Consumes one entry's bytes; the extraction advances only when it resolves. */
export type ArchiveSink = (entry: ArchiveEntryInfo, bytes: AsyncIterable<Uint8Array>) => Promise<void>;

export type ArchiveSummary = {
  /** Central-directory entries, directories included. */
  entryCount: number;
  /** Entries whose bytes were streamed to the sink. */
  fileCount: number;
  /** Uncompressed bytes handed to the sink. */
  totalBytes: number;
};

/** Translates `yauzl`'s random-access reads into pinned range requests. */
class PinnedRangeAccessReader extends RandomAccessReader {
  readonly source: ArchiveSource;
  constructor(source: ArchiveSource) {
    super();
    this.source = source;
  }
  _readStreamForRange(start: number, end: number): Readable {
    return Readable.from(this.source.readStream(start, end));
  }
}

const isDirectory = (entry: Entry): boolean =>
  ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o040000 || entry.fileName.endsWith('/');

/** Opens one staged archive and streams every entry into the sink, in order. */
export async function extractArchive(source: ArchiveSource, sink: ArchiveSink): Promise<ArchiveSummary> {
  if (source.size > ZIP_LIMITS.maxRequestBytes) {
    throw new Error(`archive exceeds its ${ZIP_LIMITS.maxRequestBytes}-byte limit`);
  }
  const reader = new PinnedRangeAccessReader(source);
  const zip = await fromRandomAccessReaderPromise(reader, source.size, {
    lazyEntries: true,
    validateEntrySizes: true,
    strictFileNames: true,
    // Entry bodies are streamed after the directory is read, so the archive
    // stays open until this function closes it.
    autoClose: false,
  });
  try {
    const entries: Entry[] = [];
    // Bounded while the directory is read: a flood of metadata is refused
    // before it is collected.
    for await (const entry of zip.eachEntry()) {
      if (entries.length >= ZIP_LIMITS.maxFiles * 8) {
        throw new Error(`archive declares more than its ${ZIP_LIMITS.maxFiles * 8}-entry limit`);
      }
      entries.push(entry);
    }
    const metadata: ZipEntry[] = entries.map((entry) => ({
      path: entry.fileName,
      size: entry.uncompressedSize,
      unixMode: entry.externalFileAttributes >>> 16,
      encrypted: (entry.generalPurposeBitFlag & 0x01) !== 0,
    }));
    const profileError = zipEntriesError(metadata);
    if (profileError) throw new Error(profileError);

    let remaining = ZIP_LIMITS.maxReleaseBytes;
    let fileCount = 0;
    let totalBytes = 0;
    for (const entry of entries) {
      if (isDirectory(entry)) {
        if (entry.compressedSize !== 0 || entry.uncompressedSize !== 0 || entry.compressionMethod !== 0) {
          throw new Error(`ZIP directory ${entry.fileName} must be empty and stored.`);
        }
        continue;
      }
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.fileName}.`);
      }
      const cap = Math.min(ZIP_LIMITS.maxFileBytes, entry.uncompressedSize, remaining);
      const basename = entry.fileName.slice(entry.fileName.lastIndexOf('/') + 1);
      await sink(
        { path: entry.fileName, mime: assetMime(basename), declaredSize: entry.uncompressedSize, crc32: entry.crc32 },
        entryBytes(zip, entry, cap),
      );
      remaining -= entry.uncompressedSize;
      if (remaining < 0) throw new Error(`release exceeds its ${ZIP_LIMITS.maxReleaseBytes}-byte unpacked budget`);
      fileCount += 1;
      totalBytes += entry.uncompressedSize;
    }
    return { entryCount: entries.length, fileCount, totalBytes };
  } finally {
    zip.close();
  }
}

/**
 * Streams one entry's decompressed bytes, counting them as they pass. A body that
 * runs past its cap, disagrees with the declared size or fails its CRC is an
 * integrity failure — the caller sees an error, never a truncated file.
 */
async function* entryBytes(zip: ZipFile, entry: Entry, cap: number): AsyncIterable<Uint8Array> {
  const stream = await zip.openReadStreamPromise(entry);
  const crc = createCrc32();
  let seen = 0;
  try {
    for await (const chunk of stream) {
      if (!(chunk instanceof Uint8Array)) throw new Error(`ZIP entry ${entry.fileName} yielded a non-byte chunk`);
      seen += chunk.byteLength;
      if (seen > cap) throw new Error(`ZIP entry ${entry.fileName} exceeds its unpacked budget`);
      crc.update(chunk);
      yield chunk;
    }
  } finally {
    stream.destroy();
  }
  if (seen !== entry.uncompressedSize) {
    throw new Error(`ZIP deflated entry ${entry.fileName} has a corrupt size.`);
  }
  if (crc.digest() !== entry.crc32) throw new Error(`ZIP entry ${entry.fileName} failed its CRC-32 check.`);
}
