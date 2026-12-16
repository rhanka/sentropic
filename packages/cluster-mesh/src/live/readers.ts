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
import { canonicalDecodeLiveValue, type LiveFactDto } from './codecs.js';
import { LIVE_LEASED_V2_CLAIM, LIVE_MANIFEST_RECORD_KEY } from './descriptor.js';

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

    const executePinnedSlice = async (pin: GenerationPinV2): Promise<{
      readonly facts: readonly LivePinnedFactEntry[];
      readonly encodedBytes: number;
      readonly nextOffset: number | null;
    }> => {
      // Enumerate deterministic (view, key) index across the pinned generation vector
      const allTargets: { readonly view: string; readonly key: string }[] = [];
      for (const view of views) {
        const manifestRaw = await v2.readPinned(pin, view, LIVE_MANIFEST_RECORD_KEY);
        const keys = parseManifest(manifestRaw);
        for (const key of keys) {
          allTargets.push({ view, key });
        }
      }

      const collected: LivePinnedFactEntry[] = [];
      let totalBytes = 2; // JSON array framing overhead
      let idx = offset;

      while (idx < allTargets.length && collected.length < maxFacts) {
        const target = allTargets[idx]!;
        const raw = await v2.readPinned(pin, target.view, target.key);
        if (raw === null) {
          idx += 1;
          continue;
        }
        const entryBytes = Buffer.byteLength(raw, 'utf8') + Buffer.byteLength(target.view, 'utf8') + Buffer.byteLength(target.key, 'utf8') + 32;
        if (collected.length > 0 && totalBytes + entryBytes > maxBytes) {
          break;
        }
        if (collected.length === 0 && entryBytes > maxBytes) {
          throw new StorageInvalidCommandError(`single fact ${target.key} exceeds page byte limit (${entryBytes} > ${maxBytes})`);
        }
        const fact = canonicalDecodeLiveValue<LiveFactDto>(raw);
        collected.push(Object.freeze({ view: target.view, key: target.key, fact }));
        totalBytes += entryBytes;
        idx += 1;
      }

      return {
        facts: Object.freeze(collected),
        encodedBytes: totalBytes,
        nextOffset: idx < allTargets.length ? idx : null,
      };
    };

    try {
      const sliced = await executePinnedSlice(activePin);
      if (sliced.nextOffset === null) {
        await v2.release(activePin);
        return Object.freeze({
          outcome: 'page',
          views,
          generations: activePin.generations,
          storeIncarnation: this.kernel.incarnation,
          facts: sliced.facts,
          encodedBytes: sliced.encodedBytes,
          cursor: null,
          reopened,
        });
      }
      const nextCursor: LiveReaderCursor = Object.freeze({
        cursorVersion: 1,
        storeIncarnation: this.kernel.incarnation,
        views,
        generations: activePin.generations,
        pin: activePin,
        offset: sliced.nextOffset,
      });
      return Object.freeze({
        outcome: 'page',
        views,
        generations: activePin.generations,
        storeIncarnation: this.kernel.incarnation,
        facts: sliced.facts,
        encodedBytes: sliced.encodedBytes,
        cursor: nextCursor,
        reopened,
      });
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
          const sliced = await executePinnedSlice(reopenedPin);
          if (sliced.nextOffset === null) {
            await v2.release(reopenedPin);
            return Object.freeze({
              outcome: 'page',
              views,
              generations: reopenedPin.generations,
              storeIncarnation: this.kernel.incarnation,
              facts: sliced.facts,
              encodedBytes: sliced.encodedBytes,
              cursor: null,
              reopened,
            });
          }
          const nextCursor: LiveReaderCursor = Object.freeze({
            cursorVersion: 1,
            storeIncarnation: this.kernel.incarnation,
            views,
            generations: reopenedPin.generations,
            pin: reopenedPin,
            offset: sliced.nextOffset,
          });
          return Object.freeze({
            outcome: 'page',
            views,
            generations: reopenedPin.generations,
            storeIncarnation: this.kernel.incarnation,
            facts: sliced.facts,
            encodedBytes: sliced.encodedBytes,
            cursor: nextCursor,
            reopened,
          });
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
