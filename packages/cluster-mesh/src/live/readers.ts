// Row 20 (L3a-L2) — Bounded pinned readers over leased-snapshots-v2
// (SPEC_L3A §§8.3, 12.1, 15, 16.1; SPEC_LIVE §13; plan/09 L3a-L2).
//
// Guarantees:
// - Every page is strictly bounded to <= 200 facts AND <= 1 MiB encoded bytes.
// - Single-view and multi-repository reads pin one exact published generation vector.
// - Expired pins reopen the exact boundary via Q2-A authenticated reopening when enabled.
// - Reclaimed/disposed generations return deterministic stale-boundary restart.
// - Ordinary authorization/barrier denials (reason === undefined) NEVER resync or reopen.

import type { ScopeGrant } from '../storage/authority.js';
import type { GenerationPinV2, StorageScope } from '../storage/contracts.js';
import {
  isStorageDeniedReason,
  StorageDeniedError,
  StorageInvalidCommandError,
  type StorageDeniedReason,
} from '../storage/errors.js';
import type { ScopedRuntime } from '../storage/scope-runtime.js';
import type { SqliteKernel } from '../storage/sqlite/index.js';
import {
  canonicalEncodeValue,
  decodeStoredLiveFact,
  type LiveFactDto,
} from './codecs.js';
import {
  LIVE_INDEX_CHUNK_SIZE,
  LIVE_INDEX_META_KEY,
  LIVE_LEASED_V2_CLAIM,
  LIVE_MANIFEST_RECORD_KEY,
  liveIndexChunkKey,
} from './descriptor.js';

export const MAX_READER_PAGE_FACTS = 200 as const;
export const MAX_READER_PAGE_BYTES = 1_048_576 as const;
export const DEFAULT_READER_PIN_TTL_MS = 60_000 as const;

export interface LiveReaderCursor {
  readonly cursorVersion: 1;
  readonly storeIncarnation: string;
  readonly views: readonly string[];
  readonly generations: Readonly<Record<string, string | null>>;
  readonly pin: GenerationPinV2;
  readonly offset: number;
}

export interface LiveReadPageRequest {
  readonly views: readonly string[];
  readonly cursor?: LiveReaderCursor;
  readonly limitFacts?: number;
  readonly limitBytes?: number;
  readonly ttlMs?: number;
  readonly allowReopen?: boolean;
  /** Optional observer hook reporting every pinned record key read during bounded traversal. */
  readonly onReadPinnedKey?: (view: string, key: string) => void;
}

export interface LivePinnedFactEntry {
  readonly view: string;
  readonly key: string;
  readonly fact: LiveFactDto;
}

export interface LiveReadPageSuccess {
  readonly outcome: 'page';
  readonly views: readonly string[];
  readonly generations: Readonly<Record<string, string | null>>;
  readonly storeIncarnation: string;
  readonly facts: readonly LivePinnedFactEntry[];
  readonly encodedBytes: number;
  readonly cursor: LiveReaderCursor | null;
  readonly reopened: boolean;
}

export interface LiveReadPageStaleBoundary {
  readonly outcome: 'stale-boundary';
  readonly reason: StorageDeniedReason;
  readonly restartRequired: true;
  readonly views: readonly string[];
}

export type LiveReadPageResult = LiveReadPageSuccess | LiveReadPageStaleBoundary;

const normalizeViews = (views: readonly string[]): readonly string[] => {
  if (!Array.isArray(views) || views.length === 0) {
    throw new StorageInvalidCommandError('reader requires at least one view');
  }
  const unique = [...new Set(views)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const v of unique) {
    if (typeof v !== 'string' || v.length === 0) {
      throw new StorageInvalidCommandError('invalid view name in reader request');
    }
  }
  return Object.freeze(unique);
};

const parseManifest = (raw: string | null): readonly string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

interface ViewIndexMeta {
  readonly view: string;
  readonly totalKeys: number;
  readonly chunkSize: number;
  readonly chunkCount: number;
  readonly legacyKeys: readonly string[] | null;
}

const buildSizedPage = (
  views: readonly string[],
  pin: GenerationPinV2,
  storeIncarnation: string,
  facts: readonly LivePinnedFactEntry[],
  nextOffset: number | null,
  reopened: boolean,
): LiveReadPageSuccess => {
  const cursor: LiveReaderCursor | null =
    nextOffset === null
      ? null
      : Object.freeze({
          cursorVersion: 1 as const,
          storeIncarnation,
          views,
          generations: pin.generations,
          pin,
          offset: nextOffset,
        });
  let encodedBytes = 0;
  for (let iter = 0; iter < 8; iter += 1) {
    const candidate: LiveReadPageSuccess = {
      outcome: 'page',
      views,
      generations: pin.generations,
      storeIncarnation,
      facts,
      encodedBytes,
      cursor,
      reopened,
    };
    const measured = canonicalEncodeValue(candidate).byteLength;
    if (measured === encodedBytes) {
      return Object.freeze(candidate);
    }
    encodedBytes = measured;
  }
  // `encodedBytes` MUST equal the canonical serialized response size: a non-converged framing
  // would report a size that no longer matches the page it describes.
  throw new StorageInvalidCommandError('reader page framing failed to reach a canonical fixed point');
};

export class LivePinnedReader {
  constructor(private readonly kernel: SqliteKernel) {}

  #bind(grant: ScopeGrant<unknown>): ScopedRuntime {
    return this.kernel.bindNew(grant) as unknown as ScopedRuntime;
  }

  async readPage(
    _scope: StorageScope,
    grant: ScopeGrant<unknown>,
    request: LiveReadPageRequest,
  ): Promise<LiveReadPageResult> {
    const views = normalizeViews(request.views);
    const maxFacts = Math.min(
      request.limitFacts !== undefined && Number.isSafeInteger(request.limitFacts) && request.limitFacts > 0
        ? request.limitFacts
        : MAX_READER_PAGE_FACTS,
      MAX_READER_PAGE_FACTS,
    );
    const maxBytes = Math.min(
      request.limitBytes !== undefined && Number.isSafeInteger(request.limitBytes) && request.limitBytes > 0
        ? request.limitBytes
        : MAX_READER_PAGE_BYTES,
      MAX_READER_PAGE_BYTES,
    );
    const ttlMs = request.ttlMs ?? DEFAULT_READER_PIN_TTL_MS;
    const allowReopen = request.allowReopen ?? true;

    const bound = this.#bind(grant);
    const v2 = bound.leasedSnapshotsV2(LIVE_LEASED_V2_CLAIM);

    let activePin: GenerationPinV2;
    let offset = 0;
    let reopened = false;

    if (request.cursor) {
      const c = request.cursor;
      if (c.cursorVersion !== 1 || c.storeIncarnation !== this.kernel.incarnation) {
        throw new StorageDeniedError('Denied');
      }
      const cursorViews = normalizeViews(c.views);
      if (cursorViews.length !== views.length || cursorViews.some((v, i) => v !== views[i])) {
        throw new StorageDeniedError('Denied');
      }
      if (!Number.isSafeInteger(c.offset) || c.offset < 0) {
        throw new StorageInvalidCommandError('invalid cursor offset');
      }
      activePin = c.pin;
      offset = c.offset;
    } else {
      activePin = await v2.pin(views, ttlMs);
    }

    const readPinnedObserved = async (
      pin: GenerationPinV2,
      view: string,
      key: string,
    ): Promise<string | null> => {
      request.onReadPinnedKey?.(view, key);
      return v2.readPinned(pin, view, key);
    };

    const executePinnedSlice = async (
      pin: GenerationPinV2,
      wasReopened: boolean,
    ): Promise<LiveReadPageSuccess> => {
      // Bounded indexed metadata lookup: read ONLY idx:meta per view (never materialize entire manifest!)
      const viewMetas: ViewIndexMeta[] = [];
      let totalTargetCount = 0;
      for (const view of views) {
        const metaRaw = await readPinnedObserved(pin, view, LIVE_INDEX_META_KEY);
        if (metaRaw !== null) {
          const parsed = JSON.parse(metaRaw) as {
            totalKeys?: number;
            chunkSize?: number;
            chunkCount?: number;
          };
          const totalKeys = Number(parsed.totalKeys ?? 0);
          const chunkSize = Math.max(1, Number(parsed.chunkSize ?? LIVE_INDEX_CHUNK_SIZE));
          const chunkCount = Number(parsed.chunkCount ?? Math.ceil(totalKeys / chunkSize));
          viewMetas.push({ view, totalKeys, chunkSize, chunkCount, legacyKeys: null });
          totalTargetCount += totalKeys;
        } else {
          // Legacy fallback only for pre-chunked generations without idx:meta
          const manifestRaw = await readPinnedObserved(pin, view, LIVE_MANIFEST_RECORD_KEY);
          const keys = parseManifest(manifestRaw);
          viewMetas.push({
            view,
            totalKeys: keys.length,
            chunkSize: LIVE_INDEX_CHUNK_SIZE,
            chunkCount: 0,
            legacyKeys: keys,
          });
          totalTargetCount += keys.length;
        }
      }

      // Lazy per-chunk cache: reads ONLY the chunk(s) intersecting [offset, end)
      const chunkCache = new Map<string, readonly string[]>();
      const resolveTargetAt = async (
        globalIdx: number,
      ): Promise<{ readonly view: string; readonly key: string } | null> => {
        let remaining = globalIdx;
        for (const meta of viewMetas) {
          if (remaining < meta.totalKeys) {
            if (meta.legacyKeys !== null) {
              const key = meta.legacyKeys[remaining];
              return key !== undefined ? { view: meta.view, key } : null;
            }
            const chunkIdx = Math.floor(remaining / meta.chunkSize);
            const inChunkOffset = remaining - chunkIdx * meta.chunkSize;
            const cacheKey = `${meta.view}\0${chunkIdx}`;
            let chunk = chunkCache.get(cacheKey);
            if (!chunk) {
              const chunkRaw = await readPinnedObserved(pin, meta.view, liveIndexChunkKey(chunkIdx));
              chunk = parseManifest(chunkRaw);
              chunkCache.set(cacheKey, chunk);
            }
            const key = chunk[inChunkOffset];
            return key !== undefined ? { view: meta.view, key } : null;
          }
          remaining -= meta.totalKeys;
        }
        return null;
      };

      const collected: LivePinnedFactEntry[] = [];
      let idx = offset;

      // Exact empty-page framing overhead (with and without cursor)
      const emptyWithCursorBytes = buildSizedPage(
        views,
        pin,
        this.kernel.incarnation,
        [],
        totalTargetCount,
        wasReopened,
      ).encodedBytes;
      const emptyNoCursorBytes = buildSizedPage(
        views,
        pin,
        this.kernel.incarnation,
        [],
        null,
        wasReopened,
      ).encodedBytes;
      let factsArrayContentBytes = 0;

      while (idx < totalTargetCount && collected.length < maxFacts) {
        const target = await resolveTargetAt(idx);
        if (!target) {
          idx += 1;
          continue;
        }
        const raw = await readPinnedObserved(pin, target.view, target.key);
        if (raw === null) {
          idx += 1;
          continue;
        }
        const fact = decodeStoredLiveFact<LiveFactDto>(raw);
        const entry: LivePinnedFactEntry = Object.freeze({ view: target.view, key: target.key, fact });
        const entryBytes = canonicalEncodeValue(entry).byteLength;
        const commaBytes = collected.length > 0 ? 1 : 0;
        const willHaveMore = idx + 1 < totalTargetCount;
        const estimatedTotal =
          (willHaveMore ? emptyWithCursorBytes : emptyNoCursorBytes) +
          factsArrayContentBytes +
          commaBytes +
          entryBytes +
          16; // small slack for encodedBytes/offset digit growth

        if (estimatedTotal > maxBytes) {
          // Verify against the exact canonical serialized page size before rejecting!
          const candidateFacts = [...collected, entry];
          const exactCandidate = buildSizedPage(
            views,
            pin,
            this.kernel.incarnation,
            candidateFacts,
            willHaveMore ? idx + 1 : null,
            wasReopened,
          );
          if (exactCandidate.encodedBytes > maxBytes) {
            if (collected.length === 0) {
              throw new StorageInvalidCommandError(
                `single fact ${target.key} exceeds page byte limit (${exactCandidate.encodedBytes} > ${maxBytes})`,
              );
            }
            break;
          }
        }

        collected.push(entry);
        factsArrayContentBytes += commaBytes + entryBytes;
        idx += 1;
      }

      // Final exact canonical response check (guarantees canonicalEncodeValue(page).byteLength === page.encodedBytes <= maxBytes)
      let nextOffset: number | null = idx < totalTargetCount ? idx : null;
      let page = buildSizedPage(
        views,
        pin,
        this.kernel.incarnation,
        Object.freeze([...collected]),
        nextOffset,
        wasReopened,
      );
      while (page.encodedBytes > maxBytes && collected.length > 1) {
        collected.pop();
        idx -= 1;
        nextOffset = idx < totalTargetCount ? idx : null;
        page = buildSizedPage(
          views,
          pin,
          this.kernel.incarnation,
          Object.freeze([...collected]),
          nextOffset,
          wasReopened,
        );
      }
      if (page.encodedBytes > maxBytes) {
        throw new StorageInvalidCommandError(
          collected.length > 0
            ? `single fact exceeds page byte limit (${page.encodedBytes} > ${maxBytes})`
            : `empty page framing exceeds page byte limit (${page.encodedBytes} > ${maxBytes})`,
        );
      }

      if (page.cursor === null) {
        await v2.release(pin);
      }
      return page;
    };

    try {
      return await executePinnedSlice(activePin, reopened);
    } catch (error) {
      if (!(error instanceof StorageDeniedError)) throw error;
      // SPEC_L3A §15: undefined or unknown reason NEVER triggers reopening or resync!
      if (!isStorageDeniedReason(error.reason)) {
        throw error;
      }
      if (error.reason === 'expired' && allowReopen && request.cursor) {
        try {
          const reopenedPin = await v2.pin(views, ttlMs, {
            reopenBoundary: activePin.boundaryToken,
          });
          reopened = true;
          return await executePinnedSlice(reopenedPin, true);
        } catch (reopenErr) {
          if (reopenErr instanceof StorageDeniedError && isStorageDeniedReason(reopenErr.reason)) {
            return Object.freeze({
              outcome: 'stale-boundary',
              reason: reopenErr.reason,
              restartRequired: true,
              views,
            });
          }
          throw reopenErr;
        }
      }
      return Object.freeze({
        outcome: 'stale-boundary',
        reason: error.reason,
        restartRequired: true,
        views,
      });
    }
  }

  async closeCursor(
    _scope: StorageScope,
    grant: ScopeGrant<unknown>,
    cursor: LiveReaderCursor,
  ): Promise<void> {
    const bound = this.#bind(grant);
    const v2 = bound.leasedSnapshotsV2(LIVE_LEASED_V2_CLAIM);
    await v2.release(cursor.pin);
  }
}
