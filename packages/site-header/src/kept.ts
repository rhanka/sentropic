export const KEPT_DB_NAME = 'kept';
export const KEPT_DB_VERSION = 1;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const PENDING_SIGNOUT_KEY = 'sentropic:pending-signout';
const PENDING_ERASE_KEY = 'sentropic:pending-kept-erase';
const NO_DATABASE = new Error('kept_database_absent');
const BROADCAST_NAME = 'sentropic-kept';
const OWNER_KEY = 'current';
const ALL_STORES = ['owner', 'texts', 'copies'] as const;
export type KeptStoreName = (typeof ALL_STORES)[number];
export type KeptOwner = {
  person: string | null; displayName: string | null; sessionEndsAt: number | null; lastSeenAt: number | null; generation: number;
};
export type KeptGuard = { person: string; generation: number };
export type KeptWriteResult = 'written' | 'stale' | 'refused';
export type KeptBroadcast = { type: 'erased' | 'person-changed' | 'texts-changed'; generation: number; person?: string };
export type PendingSignOut = { person: string; sessionEndsAt: number };
export interface KeptTx {
  get<T>(store: KeptStoreName, key: string): Promise<T | undefined>;
  put(store: KeptStoreName, key: string, value: unknown): Promise<void>;
  delete(store: KeptStoreName, key: string): Promise<void>;
  clear(store: KeptStoreName): Promise<void>;
  entries<T>(store: 'texts' | 'copies'): Promise<Array<{ key: string; value: T }>>;
}
export interface KeptBackend {
  readonly available: boolean;
  transaction<T>(stores: readonly KeptStoreName[], mode: 'readonly' | 'readwrite', run: (tx: KeptTx) => Promise<T> | T, existingOnly?: boolean, signal?: AbortSignal): Promise<T>;
  close(): void;
}
export function isStandaloneApp(
  win: Pick<Window, 'matchMedia' | 'navigator'> | null | undefined = typeof window === 'undefined' ? undefined : window,
): boolean {
  if (!win) return false;
  if (typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches) return true;
  return (win.navigator as Navigator & { standalone?: boolean }).standalone === true;
}
function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('idb_request_failed'));
  });
}

export function createIndexedDbBackend(name = KEPT_DB_NAME): KeptBackend {
  let opened: Promise<IDBDatabase> | undefined;
  const open = (existingOnly: boolean) => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('idb_unavailable'));
    const req = existingOnly ? indexedDB.open(name) : indexedDB.open(name, KEPT_DB_VERSION);
    let absent = false;
    req.onupgradeneeded = () => {
      if (existingOnly) {
        absent = true;
        req.transaction!.abort();
        return;
      }
      const db = req.result;
      for (const store of ALL_STORES) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opened = undefined; };
      resolve(db);
    };
    req.onerror = () => { opened = undefined; reject(absent ? NO_DATABASE : req.error ?? new Error('idb_open_failed')); };
    req.onblocked = () => { opened = undefined; reject(new Error('idb_blocked')); };
  });
  return {
    get available() { return typeof indexedDB !== 'undefined'; },
    async transaction<T>(stores: readonly KeptStoreName[], mode: 'readonly' | 'readwrite', run: (tx: KeptTx) => Promise<T> | T, existingOnly = false, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const db = await open(existingOnly);
      signal?.throwIfAborted();
      const tx = db.transaction([...stores], mode);
      const abort = () => { try { tx.abort(); } catch { /* already finished */ } };
      signal?.addEventListener('abort', abort, { once: true });
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('idb_tx_error'));
        tx.onabort = () => reject(tx.error ?? new Error('idb_tx_abort'));
      });
      const wrap: KeptTx = {
        get: (store, key) => idbRequest(tx.objectStore(store).get(key)),
        put: async (store, key, value) => { await idbRequest(tx.objectStore(store).put(value, key)); },
        delete: async (store, key) => { await idbRequest(tx.objectStore(store).delete(key)); },
        clear: async (store) => { await idbRequest(tx.objectStore(store).clear()); },
        async entries<V>(store: 'texts' | 'copies') {
          const objectStore = tx.objectStore(store);
          const [keys, values] = await Promise.all([idbRequest(objectStore.getAllKeys()), idbRequest(objectStore.getAll())]);
          return keys.map((key, index) => ({ key: String(key), value: values[index] as V }));
        },
      };
      try {
        const result = await run(wrap);
        await done;
        return result;
      } catch (error) {
        done.catch(() => {});
        abort();
        throw error;
      } finally { signal?.removeEventListener('abort', abort); }
    },
    close() {
      const current = opened;
      opened = undefined;
      void current?.then((db) => db.close(), () => {});
    },
  };
}

export function createMemoryBackend(options: { refuseWrites?: boolean; failOpen?: boolean } = {}): KeptBackend & {
  readonly data: Record<KeptStoreName, Map<string, unknown>>;
  setRefuseWrites(value: boolean): void;
} {
  const data: Record<KeptStoreName, Map<string, unknown>> = { owner: new Map(), texts: new Map(), copies: new Map() };
  let refuseWrites = options.refuseWrites === true;
  let chain: Promise<unknown> = Promise.resolve();
  const clone = <T>(value: T): T => value === undefined ? value : structuredClone(value);
  return {
    data,
    get available() { return !options.failOpen; },
    setRefuseWrites(value: boolean) { refuseWrites = value; },
    transaction<T>(_stores: readonly KeptStoreName[], mode: 'readonly' | 'readwrite', run: (tx: KeptTx) => Promise<T> | T, _existingOnly?: boolean, signal?: AbortSignal) {
      const execute = async () => {
        signal?.throwIfAborted();
        if (options.failOpen || (mode === 'readwrite' && refuseWrites)) throw new Error('store_refused');
        const snapshot = mode === 'readwrite' ? { owner: new Map(data.owner), texts: new Map(data.texts), copies: new Map(data.copies) } : null;
        const tx: KeptTx = {
          get: async (store, key) => clone(data[store].get(key) as never),
          put: async (store, key, value) => { data[store].set(key, clone(value)); },
          delete: async (store, key) => { data[store].delete(key); },
          clear: async (store) => { data[store].clear(); },
          entries: async (store) => [...data[store].entries()].map(([key, value]) => ({ key, value: clone(value) as never })),
        };
        try {
          const result = await run(tx);
          signal?.throwIfAborted();
          return result;
        } catch (error) {
          if (snapshot) for (const name of ALL_STORES) { data[name].clear(); for (const [k, v] of snapshot[name]) data[name].set(k, v); }
          throw error;
        }
      };
      const next = chain.then(execute, execute);
      chain = next.then(() => {}, () => {});
      return next;
    },
    close() {},
  };
}

export interface KeptChannel {
  postMessage(message: KeptBroadcast): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close(): void;
}

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
export function recordPendingSignOut(mark: PendingSignOut, storage = defaultStorage(), key = PENDING_SIGNOUT_KEY): void {
  try { storage?.setItem(key, JSON.stringify({ person: mark.person, sessionEndsAt: mark.sessionEndsAt })); } catch { /* ignore */ }
}
export function readPendingSignOut(storage = defaultStorage(), key = PENDING_SIGNOUT_KEY): PendingSignOut | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { person?: unknown; sessionEndsAt?: unknown };
    if (typeof parsed?.person !== 'string' || !parsed.person || typeof parsed.sessionEndsAt !== 'number' || !Number.isFinite(parsed.sessionEndsAt)) return null;
    return { person: parsed.person, sessionEndsAt: parsed.sessionEndsAt };
  } catch { return null; }
}
export function clearPendingSignOut(storage = defaultStorage(), key = PENDING_SIGNOUT_KEY): void {
  try { storage?.removeItem(key); } catch { /* ignore */ }
}
export function shouldFinishSignOut(mark: PendingSignOut, current: { person?: string; sessionEndsAt?: number } | null): boolean {
  return !!current && current.person === mark.person && current.sessionEndsAt === mark.sessionEndsAt;
}

export interface KeptStoreOptions {
  installed?: boolean | (() => boolean);
  backend?: KeptBackend;
  channel?: KeptChannel | null;
  now?: () => number;
  persist?: () => Promise<boolean>;
  storage?: Storage | null;
}

export function openKeptStore(options: KeptStoreOptions = {}) {
  const installed = typeof options.installed === 'function' ? options.installed
    : options.installed === undefined ? isStandaloneApp : () => options.installed as boolean;
  const backend = options.backend ?? createIndexedDbBackend();
  const now = options.now ?? Date.now;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  let pendingErase = false;
  const needsErase = () => {
    try { return pendingErase || storage?.getItem(PENDING_ERASE_KEY) === '1'; } catch { return pendingErase; }
  };
  const markErase = (pending: boolean) => {
    pendingErase = pending;
    try {
      if (pending) storage?.setItem(PENDING_ERASE_KEY, '1');
      else storage?.removeItem(PENDING_ERASE_KEY);
    } catch { /* The current window still keeps the pending flag. */ }
  };
  let persisted = false;
  let channel: KeptChannel | null = options.channel === undefined ? null : options.channel;
  if (options.channel === undefined && typeof BroadcastChannel !== 'undefined') {
    try { channel = new BroadcastChannel(BROADCAST_NAME); } catch { channel = null; }
  }
  const broadcast = (event: KeptBroadcast) => { try { channel?.postMessage(event); } catch { /* ignore */ } };
  const askPersist = () => {
    if (persisted) return;
    persisted = true;
    const ask = options.persist ?? (typeof navigator !== 'undefined' && navigator.storage?.persist ? () => navigator.storage.persist() : undefined);
    void ask?.().catch(() => false);
  };
  const ownerMatches = (cur: KeptOwner | undefined, guard: { person: string; generation?: number }) =>
    !!cur && cur.person === guard.person && (guard.generation === undefined || cur.generation === guard.generation);
  const putEntry = async <T>(
    store: 'texts' | 'copies',
    key: string,
    value: T,
    guard: KeptGuard,
    maxCount?: number,
    accept?: (existing: T | undefined) => boolean,
    signal?: AbortSignal,
  ): Promise<KeptWriteResult> => {
    if (!installed() || !backend.available || needsErase()) return 'refused';
    try {
      return await backend.transaction(['owner', store], 'readwrite', async (tx) => {
        if (!ownerMatches(await tx.get<KeptOwner>('owner', OWNER_KEY), guard)) return 'stale';
        const existing = await tx.get<T>(store, key);
        if (accept && !accept(existing)) return 'stale';
        if (maxCount !== undefined && existing === undefined && (await tx.entries(store)).length >= maxCount) return 'refused';
        await tx.put(store, key, value);
        return 'written';
      }, false, signal);
    } catch { return 'refused'; }
  };
  const listEntries = async <T>(store: 'texts' | 'copies', guard: { person: string; generation?: number }) => {
    if (!installed() || !backend.available || needsErase()) return [] as Array<{ key: string; value: T }>;
    try {
      return await backend.transaction(['owner', store], 'readonly', async (tx) =>
        ownerMatches(await tx.get<KeptOwner>('owner', OWNER_KEY), guard) ? tx.entries<T>(store) : []);
    } catch { return []; }
  };

  return {
    isInstalled: () => installed(),
    needsErase,
    async owner(): Promise<KeptOwner | null> {
      if (!installed() || !backend.available || needsErase()) return null;
      try { return (await backend.transaction(['owner'], 'readonly', (tx) => tx.get<KeptOwner>('owner', OWNER_KEY))) ?? null; }
      catch { return null; }
    },
    async syncOwner(info: { person: string; displayName?: string; sessionEndsAt?: number }, signal?: AbortSignal) {
      if (!installed() || !backend.available || needsErase()) return null;
      askPersist();
      try {
        const result = await backend.transaction(ALL_STORES, 'readwrite', async (tx) => {
          const prev = await tx.get<KeptOwner>('owner', OWNER_KEY);
          const t = now();
          const changed = prev?.person != null && prev.person !== info.person;
          const generation = changed ? prev!.generation + 1 : prev?.generation ?? 1;
          const rollback = prev?.lastSeenAt != null && t < prev.lastSeenAt - CLOCK_SKEW_MS;
          const expired = info.sessionEndsAt != null && t >= info.sessionEndsAt;
          let copiesCleared = false;
          if (changed) { await tx.clear('texts'); await tx.clear('copies'); copiesCleared = true; }
          else if (rollback || expired) { await tx.clear('copies'); copiesCleared = true; }
          await tx.put('owner', OWNER_KEY, {
            person: info.person, displayName: info.displayName ?? null,
            sessionEndsAt: info.sessionEndsAt ?? null, lastSeenAt: Math.max(prev?.lastSeenAt ?? 0, t), generation,
          } satisfies KeptOwner);
          return { generation, changed, copiesCleared, expired };
        }, false, signal);
        if (result.changed) broadcast({ type: 'person-changed', generation: result.generation, person: info.person });
        return result;
      } catch { return null; }
    },
    async checkState() {
      if (!installed() || !backend.available || needsErase()) return null;
      try {
        return await backend.transaction(['owner', 'copies'], 'readwrite', async (tx) => {
          const prev = await tx.get<KeptOwner>('owner', OWNER_KEY);
          if (!prev) return { owner: null, expired: false, copiesCleared: false };
          const t = now();
          const rollback = prev.lastSeenAt != null && t < prev.lastSeenAt - CLOCK_SKEW_MS;
          const expired = prev.sessionEndsAt != null && t >= prev.sessionEndsAt;
          const copiesCleared = rollback || expired;
          if (copiesCleared) await tx.clear('copies');
          const lastSeenAt = Math.max(prev.lastSeenAt ?? 0, t);
          const owner = lastSeenAt !== prev.lastSeenAt ? { ...prev, lastSeenAt } : prev;
          if (owner !== prev) await tx.put('owner', OWNER_KEY, owner);
          return { owner, expired, copiesCleared };
        });
      } catch { return null; }
    },
    async clearCopies() {
      if (!installed() || !backend.available) return;
      try { await backend.transaction(['copies'], 'readwrite', (tx) => tx.clear('copies')); } catch { /* ignore */ }
    },
    async erase(signal?: AbortSignal): Promise<boolean> {
      if (!backend.available && !installed() && !needsErase()) return true;
      markErase(true);
      try {
        const generation = await backend.transaction(ALL_STORES, 'readwrite', async (tx) => {
          const prev = await tx.get<KeptOwner>('owner', OWNER_KEY);
          const next = (prev?.generation ?? 0) + 1;
          await tx.clear('texts');
          await tx.clear('copies');
          await tx.put('owner', OWNER_KEY, {
            person: null, displayName: null, sessionEndsAt: null, lastSeenAt: Math.max(prev?.lastSeenAt ?? 0, now()), generation: next,
          } satisfies KeptOwner);
          return next;
        }, true, signal);
        markErase(false);
        broadcast({ type: 'erased', generation });
        return true;
      } catch (error) {
        if (error !== NO_DATABASE) return false;
        markErase(false);
        return true;
      }
    },
    putText: <T>(key: string, value: T, guard: KeptGuard, maxCount?: number, accept?: (existing: T | undefined) => boolean, signal?: AbortSignal) =>
      putEntry('texts', key, value, guard, maxCount, accept, signal),
    listTexts: <T>(guard: { person: string; generation?: number }) => listEntries<T>('texts', guard),
    async deleteText<T = unknown>(key: string, guard: KeptGuard, accept?: (existing: T | undefined) => boolean): Promise<boolean> {
      if (!installed() || !backend.available) return false;
      try {
        return await backend.transaction(['owner', 'texts'], 'readwrite', async (tx) => {
          if (!ownerMatches(await tx.get<KeptOwner>('owner', OWNER_KEY), guard)) return false;
          if (accept && !accept(await tx.get<T>('texts', key))) return false;
          await tx.delete('texts', key);
          return true;
        });
      } catch { return false; }
    },
    notifyTextsChanged(generation: number) { broadcast({ type: 'texts-changed', generation }); },
    onChange(listener: (event: KeptBroadcast) => void) {
      if (!channel) return () => {};
      const handler = (event: { data: unknown }) => {
        const data = event.data as Partial<KeptBroadcast> | null;
        if (data && (data.type === 'erased' || data.type === 'person-changed' || data.type === 'texts-changed') && typeof data.generation === 'number') {
          listener(data as KeptBroadcast);
        }
      };
      channel.addEventListener('message', handler);
      return () => channel?.removeEventListener('message', handler);
    },
    close() { channel?.close(); backend.close(); },
  };
}
export type KeptStore = ReturnType<typeof openKeptStore>;
