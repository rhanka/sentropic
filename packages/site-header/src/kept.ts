export const KEPT_DB_NAME = 'kept';
export const KEPT_DB_VERSION = 1;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const PENDING_SIGNOUT_KEY = 'sentropic:pending-signout';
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
  exists?(): Promise<boolean>;
  transaction<T>(stores: readonly KeptStoreName[], mode: 'readonly' | 'readwrite', run: (tx: KeptTx) => Promise<T> | T): Promise<T>;
  close(): void;
}
export function isStandaloneApp(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) return true;
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}
function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('idb_request_failed'));
  });
}

export function createIndexedDbBackend(name = KEPT_DB_NAME): KeptBackend {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('idb_unavailable'));
    const req = indexedDB.open(name, KEPT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const store of ALL_STORES) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opened = undefined; };
      resolve(db);
    };
    req.onerror = () => { opened = undefined; reject(req.error ?? new Error('idb_open_failed')); };
    req.onblocked = () => { opened = undefined; reject(new Error('idb_blocked')); };
  });
  return {
    get available() { return typeof indexedDB !== 'undefined'; },
    async exists() {
      if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') return true;
      try { return (await indexedDB.databases()).some((info) => info.name === name); } catch { return true; }
    },
    async transaction<T>(stores: readonly KeptStoreName[], mode: 'readonly' | 'readwrite', run: (tx: KeptTx) => Promise<T> | T) {
      const db = await open();
      const tx = db.transaction([...stores], mode);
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
        try { tx.abort(); } catch { /* already finished */ }
        throw error;
      }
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
    transaction<T>(_stores: readonly KeptStoreName[], mode: 'readonly' | 'readwrite', run: (tx: KeptTx) => Promise<T> | T) {
      const execute = async () => {
        if (options.failOpen || (mode === 'readwrite' && refuseWrites)) throw new Error('store_refused');
        const snapshot = mode === 'readwrite' ? { owner: new Map(data.owner), texts: new Map(data.texts), copies: new Map(data.copies) } : null;
        const tx: KeptTx = {
          get: async (store, key) => clone(data[store].get(key) as never),
          put: async (store, key, value) => { data[store].set(key, clone(value)); },
          delete: async (store, key) => { data[store].delete(key); },
          clear: async (store) => { data[store].clear(); },
          entries: async (store) => [...data[store].entries()].map(([key, value]) => ({ key, value: clone(value) as never })),
        };
        try { return await run(tx); } catch (error) {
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
export function recordPendingSignOut(mark: PendingSignOut, storage = defaultStorage()): void {
  try { storage?.setItem(PENDING_SIGNOUT_KEY, JSON.stringify({ person: mark.person, sessionEndsAt: mark.sessionEndsAt })); } catch { /* ignore */ }
}
export function readPendingSignOut(storage = defaultStorage()): PendingSignOut | null {
  try {
    const raw = storage?.getItem(PENDING_SIGNOUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { person?: unknown; sessionEndsAt?: unknown };
    if (typeof parsed?.person !== 'string' || !parsed.person || typeof parsed.sessionEndsAt !== 'number' || !Number.isFinite(parsed.sessionEndsAt)) return null;
    return { person: parsed.person, sessionEndsAt: parsed.sessionEndsAt };
  } catch { return null; }
}
export function clearPendingSignOut(storage = defaultStorage()): void {
  try { storage?.removeItem(PENDING_SIGNOUT_KEY); } catch { /* ignore */ }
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
}
