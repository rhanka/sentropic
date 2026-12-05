// K5 kernel generation protocol (L3a v4.1 frozen §12.2; plan/09 L3b-S K5).
// The kernel issues generation identities; begin captures the published
// generation and pointer version, and the caller cannot refresh that base:
// every call resolves the kernel record, never the caller's object. States:
// staging -> sealing -> sealed -> published -> superseded, and
// staging/sealing/sealed -> aborted. A backend supplies one all-or-nothing
// section per scope (GenerationStore) and advertises only what it qualified.

import { createHash, randomBytes } from 'node:crypto';
import { StorageCasConflictError, StorageInvalidCommandError, StorageNotFoundError } from './errors.js';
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
export interface GenerationAccess {
  readonly scope: StorageScope;
  readonly clock: () => string;
  require(operation: 'read' | 'write' | 'publish' | 'maintain'): void;
}

interface GenerationRow { view: string; state: GenerationState; base: GenerationBase; records: Values; projections: Values; frozen: string[] | null; sealed: number; content?: Values; contentProjections?: Values }
interface ViewRow { generation: string | null; version: number; metadata: string | null; journal: { generation: string; pointerVersion: number; receipt: string }[]; receipts: Record<string, GenerationReceipt> }
interface State { views: Record<string, ViewRow>; generations: Record<string, GenerationRow> }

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
}
