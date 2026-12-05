// K5 kernel generation protocol (L3a v4.1 frozen §12.2; plan/09 L3b-S K5).
// The kernel issues generation identities; begin captures the published
// generation and pointer version, and the caller cannot refresh that base:
// every call resolves the kernel record, never the caller's object. States:
// staging -> sealing -> sealed -> published -> superseded, and
// staging/sealing/sealed -> aborted. A backend supplies one all-or-nothing
// section per scope (GenerationStore) and advertises only what it qualified.

import { createHash, randomBytes } from 'node:crypto';
import { StorageCasConflictError, StorageDeniedError, StorageInvalidCommandError, StorageNotFoundError, UnsupportedProfileError } from './errors.js';
import type { ProfileClaim } from './profiles.js';
import type { StorageScope } from './contracts.js';

export type GenerationState = 'staging' | 'sealing' | 'sealed' | 'published' | 'superseded' | 'aborted';
export type GenerationProfile = 'generations-v1' | 'leased-snapshots-v1';
type Values = Record<string, string>;

/** Backend SPI: the operation runs on a working copy of the scope state that
 * is committed whole on return and discarded on throw. */
export interface GenerationStore {
  readonly qualified: readonly string[];
  atomically<T>(scope: StorageScope, operation: (state: Record<string, unknown>) => T): Promise<T>;
}

export interface GenerationBase { readonly generation: string | null; readonly pointerVersion: number }
export interface GenerationHandle { readonly view: string; readonly generation: string; readonly base: GenerationBase }
export interface GenerationInput { readonly records?: Readonly<Values>; readonly projections?: Readonly<Values> }
export interface GenerationReceipt { readonly receipt: string; readonly view: string; readonly generation: string; readonly pointerVersion: number }
export interface GenerationPin { readonly pin: string; readonly generations: Readonly<Record<string, string | null>>; readonly expiresAt: string }
export interface GenerationAccess {
  readonly scope: StorageScope;
  readonly clock: () => string;
  /** True when the store qualified leased-snapshots-v1. */
  readonly leases: boolean;
  require(operation: 'read' | 'write' | 'publish' | 'maintain'): void;
}

interface GenerationRow { view: string; state: GenerationState; base: GenerationBase; records: Values; projections: Values; frozen: string[] | null; sealed: number; content?: Values; contentProjections?: Values }
interface ViewRow { generation: string | null; version: number; metadata: string | null; journal: { generation: string; pointerVersion: number; receipt: string }[]; receipts: Record<string, GenerationReceipt> }
interface PinRow { generations: Record<string, string | null>; expiresAt: string; released: boolean }
interface State { views: Record<string, ViewRow>; generations: Record<string, GenerationRow>; pins: Record<string, PinRow> }

const MEANINGS: Readonly<Record<GenerationProfile, string>> = {
  'generations-v1': 'kernel-issued ids;begin captures generation and pointer version;caller cannot refresh base;bounded seal freezes input;atomic pointer metadata projections receipt journal publication;stale base cas-conflict;rebase keeps newer observations',
  'leased-snapshots-v1': 'generation-vector pins;explicit release;kernel-clock expiry;no renewal;read-only;superseded writers never extended;unpinned disposal',
};

/** Claims advertised over a store: only the profiles it declares qualified. */
export const generationClaims = (store: GenerationStore | undefined): readonly ProfileClaim[] =>
  (['generations-v1', 'leased-snapshots-v1'] as const)
    .filter((profile) => store?.qualified.includes(profile) === true)
    .map((profile) => Object.freeze({ profile, version: '1', digest: createHash('sha256').update(`k5-generations-v1:${profile}:${MEANINGS[profile]}`, 'utf8').digest('hex') }));

const issue = (prefix: string): string => `${prefix}-${randomBytes(12).toString('hex')}`;
const own = <T>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
const name = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value === '__proto__') throw new StorageInvalidCommandError(`invalid ${what}`);
  return value;
};
const values = (input: Readonly<Values> | undefined): Values => {
  const copy: Values = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (typeof value !== 'string') throw new StorageInvalidCommandError('generation values must be strings');
    copy[name(key, 'generation key')] = value;
  }
  return copy;
};
const handleOf = (view: string, generation: string, base: GenerationBase): GenerationHandle =>
  Object.freeze({ view, generation, base: Object.freeze({ generation: base.generation, pointerVersion: base.pointerVersion }) });
const normalize = (raw: Record<string, unknown>): State => {
  raw['views'] ??= {};
  raw['generations'] ??= {};
  raw['pins'] ??= {};
  return raw as unknown as State;
};
const viewOf = (state: State, view: string): ViewRow => {
  const existing = own(state.views, name(view, 'view'));
  if (existing) return existing;
  return (state.views[view] = { generation: null, version: 0, metadata: null, journal: [], receipts: {} });
};

export class GenerationRuntime {
  readonly #store: GenerationStore;
  readonly #access: GenerationAccess;

  constructor(store: GenerationStore, access: GenerationAccess) {
    this.#store = store;
    this.#access = access;
    Object.freeze(this);
  }

  #run<T>(operation: 'read' | 'write' | 'publish' | 'maintain', body: (state: State) => T): Promise<T> {
    this.#access.require(operation);
    return this.#store.atomically(this.#access.scope, (raw) => body(normalize(raw)));
  }

  /** The kernel record for a handle; a caller-refreshed base is refused. */
  #row(state: State, handle: GenerationHandle): GenerationRow {
    const row = own(state.generations, name(handle?.generation, 'generation'));
    if (!row || row.view !== handle.view) throw new StorageNotFoundError('unknown generation');
    if (row.base.generation !== handle.base?.generation || row.base.pointerVersion !== handle.base?.pointerVersion) {
      throw new StorageInvalidCommandError('generation handle does not match the kernel record');
    }
    return row;
  }

  begin(view: string): Promise<GenerationHandle> {
    return this.#run('write', (state) => {
      const current = viewOf(state, view);
      const id = issue('gen');
      const base = { generation: current.generation, pointerVersion: current.version };
      state.generations[id] = { view, state: 'staging', base, records: {}, projections: {}, frozen: null, sealed: 0 };
      return handleOf(view, id, base);
    });
  }

  stage(handle: GenerationHandle, input: GenerationInput): Promise<void> {
    return this.#run('write', (state) => {
      const row = this.#row(state, handle);
      if (row.state !== 'staging') throw new StorageInvalidCommandError('generation input is frozen');
      Object.assign(row.records, values(input?.records));
      Object.assign(row.projections, values(input?.projections));
    });
  }

  /** Bounded sealing: the first step freezes the input, each step validates
   * at most `budget` frozen entries, the last one marks the generation sealed. */
  sealStep(handle: GenerationHandle, budget: number): Promise<{ readonly state: GenerationState; readonly remaining: number }> {
    if (!Number.isSafeInteger(budget) || budget <= 0) return Promise.reject(new StorageInvalidCommandError('invalid seal budget'));
    return this.#run('write', (state) => {
      const row = this.#row(state, handle);
      if (row.state === 'staging') {
        row.state = 'sealing';
        row.frozen = [...Object.keys(row.records).map((key) => `r:${key}`), ...Object.keys(row.projections).map((key) => `p:${key}`)].sort();
      }
      if (row.state !== 'sealing' && row.state !== 'sealed') throw new StorageInvalidCommandError(`cannot seal a ${row.state} generation`);
      const frozen = row.frozen ?? [];
      for (const entry of frozen.slice(row.sealed, row.sealed + budget)) {
        const source = entry.startsWith('r:') ? row.records : row.projections;
        if (typeof own(source, entry.slice(2)) !== 'string') throw new StorageInvalidCommandError('sealed input changed');
        row.sealed += 1;
      }
      if (row.sealed === frozen.length) row.state = 'sealed';
      return { state: row.state, remaining: frozen.length - row.sealed };
    });
  }

  /** One atomic section changes pointer, metadata, projections, receipt and
   * journal; a base that is no longer published fails with cas-conflict. */
  publish(handle: GenerationHandle, input: { readonly metadata: string }): Promise<GenerationReceipt> {
    return this.#run('publish', (state) => {
      const row = this.#row(state, handle);
      if (row.state !== 'sealed') throw new StorageInvalidCommandError('only a sealed generation publishes');
      if (typeof input?.metadata !== 'string') throw new StorageInvalidCommandError('publication requires metadata');
      const current = viewOf(state, row.view);
      if (current.generation !== row.base.generation || current.version !== row.base.pointerVersion) {
        throw new StorageCasConflictError('stale generation base');
      }
      const previous = current.generation === null ? undefined : own(state.generations, current.generation);
      if (previous) previous.state = 'superseded';
      row.content = { ...previous?.content, ...row.records };
      row.contentProjections = { ...previous?.contentProjections, ...row.projections };
      row.state = 'published';
      const receipt: GenerationReceipt = { receipt: issue('receipt'), view: row.view, generation: handle.generation, pointerVersion: current.version + 1 };
      Object.assign(current, { generation: handle.generation, version: receipt.pointerVersion, metadata: input.metadata });
      current.journal.push({ generation: handle.generation, pointerVersion: receipt.pointerVersion, receipt: receipt.receipt });
      current.receipts[handle.generation] = receipt;
      return Object.freeze({ ...receipt });
    });
  }

  /** Aborts a stale generation and begins a new one on the published base,
   * carrying only the input that no newer publication observed. */
  rebase(handle: GenerationHandle): Promise<GenerationHandle> {
    return this.#run('write', (state) => {
      const row = this.#row(state, handle);
      if (!['staging', 'sealing', 'sealed'].includes(row.state)) throw new StorageInvalidCommandError(`cannot rebase a ${row.state} generation`);
      const current = viewOf(state, row.view);
      const newer = new Set<string>();
      for (let cursor = current.generation; cursor !== row.base.generation;) {
        const published = cursor === null ? undefined : own(state.generations, cursor);
        if (!published) throw new StorageInvalidCommandError('rebase lineage is not retained');
        for (const key of Object.keys(published.records)) newer.add(`r:${key}`);
        for (const key of Object.keys(published.projections)) newer.add(`p:${key}`);
        cursor = published.base.generation;
      }
      const keep = (source: Values, prefix: string): Values => Object.fromEntries(Object.entries(source).filter(([key]) => !newer.has(`${prefix}${key}`)));
      row.state = 'aborted';
      const id = issue('gen');
      const base = { generation: current.generation, pointerVersion: current.version };
      state.generations[id] = { view: row.view, state: 'staging', base, records: keep(row.records, 'r:'), projections: keep(row.projections, 'p:'), frozen: null, sealed: 0 };
      return handleOf(row.view, id, base);
    });
  }

  abort(handle: GenerationHandle): Promise<void> {
    return this.#run('write', (state) => {
      const row = this.#row(state, handle);
      if (!['staging', 'sealing', 'sealed'].includes(row.state)) throw new StorageInvalidCommandError(`cannot abort a ${row.state} generation`);
      row.state = 'aborted';
    });
  }

  state(view: string, generation: string): Promise<GenerationState | null> {
    return this.#run('read', (state) => {
      const row = own(state.generations, name(generation, 'generation'));
      return row?.view === view ? row.state : null;
    });
  }

  pointer(view: string): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }> {
    return this.#run('read', (state) => {
      const current = viewOf(state, view);
      return { generation: current.generation, version: current.version, metadata: current.metadata };
    });
  }

  readRecord(view: string, key: string): Promise<string | null> {
    return this.#published(view, key, 'content');
  }

  readProjection(view: string, key: string): Promise<string | null> {
    return this.#published(view, key, 'contentProjections');
  }

  /** Visible only once its publication committed. */
  receipt(view: string, generation: string): Promise<GenerationReceipt | null> {
    return this.#run('read', (state) => {
      const receipt = own(viewOf(state, view).receipts, name(generation, 'generation'));
      return receipt ? Object.freeze({ ...receipt }) : null;
    });
  }

  journal(view: string): Promise<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]> {
    return this.#run('read', (state) => Object.freeze(viewOf(state, view).journal.map((entry) => Object.freeze({ ...entry }))));
  }

  /** Leases the published generation of each view until release or expiry by
   * the kernel clock. Read-only and never renewed: it keeps a retained
   * generation readable and never re-admits a superseded writer. */
  pin(views: readonly string[], ttlMs: number): Promise<GenerationPin> {
    this.#leased();
    if (!Array.isArray(views) || views.length === 0 || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      return Promise.reject(new StorageInvalidCommandError('a pin requires views and a positive lifetime'));
    }
    return this.#run('read', (state) => {
      const generations: Record<string, string | null> = {};
      for (const view of views) generations[name(view, 'view')] = viewOf(state, view).generation;
      const id = issue('pin');
      const expiresAt = new Date(Date.parse(this.#access.clock()) + ttlMs).toISOString();
      state.pins[id] = { generations, expiresAt, released: false };
      return Object.freeze({ pin: id, generations: Object.freeze({ ...generations }), expiresAt });
    });
  }

  readPinned(pin: GenerationPin, view: string, key: string): Promise<string | null> {
    this.#leased();
    return this.#run('read', (state) => {
      const row = this.#pin(state, pin);
      if (!this.#live(row)) throw new StorageDeniedError(row.released ? 'pin released' : 'pin expired', row.released ? 'released' : 'expired');
      if (!Object.hasOwn(row.generations, view)) throw new StorageInvalidCommandError('view is not pinned');
      const generation = row.generations[view];
      if (generation === null || generation === undefined) return null;
      const content = own(state.generations, generation)?.content;
      if (!content) throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
      return own(content, key) ?? null;
    });
  }

  release(pin: GenerationPin): Promise<void> {
    this.#leased();
    return this.#run('read', (state) => {
      this.#pin(state, pin).released = true;
    });
  }

  /** Disposes the superseded and aborted generations no live pin retains. */
  dispose(view: string): Promise<readonly string[]> {
    return this.#run('maintain', (state) => {
      const retained = new Set(Object.values(state.pins).filter((row) => this.#live(row)).flatMap((row) => Object.values(row.generations)));
      const disposed = Object.entries(state.generations)
        .filter(([id, row]) => row.view === view && (row.state === 'superseded' || row.state === 'aborted') && !retained.has(id))
        .map(([id]) => id)
        .sort();
      for (const id of disposed) delete state.generations[id];
      return Object.freeze(disposed);
    });
  }

  #leased(): void {
    if (!this.#access.leases) throw new UnsupportedProfileError('leased-snapshots-v1');
  }

  #live(row: PinRow): boolean {
    return !row.released && Date.parse(this.#access.clock()) < Date.parse(row.expiresAt);
  }

  #pin(state: State, pin: GenerationPin): PinRow {
    const row = own(state.pins, name(pin?.pin, 'pin'));
    if (!row) throw new StorageNotFoundError('unknown pin');
    return row;
  }

  #published(view: string, key: string, kind: 'content' | 'contentProjections'): Promise<string | null> {
    return this.#run('read', (state) => {
      const current = viewOf(state, view);
      const content = current.generation === null ? undefined : own(state.generations, current.generation)?.[kind];
      return (content && own(content, key)) ?? null;
    });
  }
}

// Shared prototype frozen: wrapping a method of one runtime cannot
// redirect the protocol of another handle.
Object.freeze(GenerationRuntime.prototype);
