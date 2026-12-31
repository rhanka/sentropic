import type { SendRequest, SessionPage, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import type { SendState, SendStateStore } from '../../../../packages/llm-mesh/src/sessions/send-state.js';

export const retentionMs = 30 * 24 * 60 * 60 * 1000;
type StoredSession = {
  id: string; record: SessionRecord; page?: SessionPage; firstQuestion?: string; firstQuestionKey?: string; expiresAt: number;
  requiresOwnerSend?: boolean;
};
type StoredSend = {
  sessionId: string; inputId: string; state: SendState; request?: SendRequest; expiresAt: number; firstQuestionKey?: string;
};

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function createSessionStore(now = Date.now) {
  let connection: Promise<IDBDatabase> | undefined;
  const database = () => connection ??= open().catch(error => { connection = undefined; throw error; });
  async function open() {
    const request = indexedDB.open('web-sessions', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('sessions', { keyPath: 'id' }).createIndex('expiresAt', 'expiresAt');
      const sends = db.createObjectStore('sends', { keyPath: ['sessionId', 'inputId'] });
      sends.createIndex('expiresAt', 'expiresAt');
      sends.createIndex('sessionId', 'sessionId');
    };
    const db = await result(request);
    db.onversionchange = () => { db.close(); connection = undefined; };
    return db;
  }

  async function transact<T>(mode: IDBTransactionMode, run: (sessions: IDBObjectStore, sends: IDBObjectStore) => Promise<T>) {
    const tx = (await database()).transaction(['sessions', 'sends'], mode);
    const complete = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Storage transaction aborted'));
    });
    const work = run(tx.objectStore('sessions'), tx.objectStore('sends')).catch(error => {
      try { tx.abort(); } catch { /* Transaction already ended. */ }
      throw error;
    });
    const [value] = await Promise.all([work, complete]);
    return value;
  }

  const alive = <T extends { expiresAt: number }>(row: T | undefined): row is T => !!row && row.expiresAt > now();
  const expiry = () => now() + retentionMs;
  const unconfirmed = (row: StoredSend | undefined): row is StoredSend & { request: SendRequest } =>
    alive(row) && !!row.request && (row.state.phase === 'pressing'
      || (row.state.phase === 'settled' && row.state.delivery.disposition === 'uncertain'));
  async function erase(sessions: IDBObjectStore, sends: IDBObjectStore, id: IDBValidKey) {
    const keys = await result(sends.index('sessionId').getAllKeys(id));
    await Promise.all([result(sessions.delete(id)), ...keys.map(key => result(sends.delete(key)))]);
  }

  return {
    add: (record: SessionRecord, firstQuestion?: string, firstQuestionKey?: string) => transact('readwrite', async sessions => {
      await result(sessions.add({ id: record.id, record, firstQuestion, firstQuestionKey, expiresAt: expiry() } satisfies StoredSession));
    }),
    rebind: (id: string, address: string, firstQuestionKey: string) => transact('readwrite', async sessions => {
      const row: StoredSession | undefined = await result(sessions.get(id));
      if (!alive(row)) throw Error('not_open');
      const record = { ...row.record, address };
      if (row.firstQuestionKey !== firstQuestionKey || row.record.address !== address) {
        await result(sessions.put({ ...row, record, firstQuestionKey, requiresOwnerSend: true, expiresAt: expiry() }));
      }
      return record;
    }),
    get: (id: string) => transact('readwrite', async sessions => {
      const row: StoredSession | undefined = await result(sessions.get(id));
      if (!alive(row)) return;
      const current = { ...row, expiresAt: expiry() };
      await result(sessions.put(current));
      return current;
    }),
    list: () => transact('readonly', async sessions => {
      const rows: StoredSession[] = await result(sessions.index('expiresAt').getAll(IDBKeyRange.lowerBound(now(), true)));
      return rows.map(row => row.record);
    }),
    savePage: (id: string, page: SessionPage) => transact('readwrite', async sessions => {
      const row: StoredSession | undefined = await result(sessions.get(id));
      if (!alive(row)) return;
      await result(sessions.put({ ...row, page, expiresAt: expiry(), record: {
        ...row.record, partial: page.partial, lastReadAt: new Date(now()).toISOString(),
      } } satisfies StoredSession));
    }),
    remove: (id: string) => transact('readwrite', (sessions, sends) => erase(sessions, sends, id)),
    purge: () => transact('readwrite', async (sessions, sends) => {
      const expired = IDBKeyRange.upperBound(now());
      const ids = await result(sessions.index('expiresAt').getAllKeys(expired));
      await Promise.all(ids.map(id => erase(sessions, sends, id)));
      const keys = await result(sends.index('expiresAt').getAllKeys(expired));
      await Promise.all(keys.map(key => result(sends.delete(key))));
    }),
    pendingRequest: (sessionId: string, inputId: string) => transact('readonly', async (_, sends) => {
      const row: StoredSend | undefined = await result(sends.get([sessionId, inputId]));
      return alive(row) ? row.request : undefined;
    }),
    unconfirmed: (sessionId: string) => transact('readonly', async (_, sends) => {
      const rows: StoredSend[] = await result(sends.index('sessionId').getAll(sessionId));
      return rows.find(unconfirmed)?.inputId;
    }),
    resolveUnconfirmed: (sessionId: string, inputId: string, sent: boolean) => transact('readwrite', async (sessions, sends) => {
      const session: StoredSession | undefined = await result(sessions.get(sessionId));
      const row: StoredSend | undefined = await result(sends.get([sessionId, inputId]));
      if (!alive(session) || !unconfirmed(row)) throw Error('not_open');
      const state: SendState = { phase: 'settled', delivery: { inputId, disposition: 'uncertain' } };
      await result(sends.put({ ...row, state, request: undefined } satisfies StoredSend));
      return sent ? undefined : row.request.text;
    }),
    sendStates: (sessionId: string, draft?: SendRequest): SendStateStore => ({
      read: inputId => transact('readonly', async (_, sends) => {
        const row: StoredSend | undefined = await result(sends.get([sessionId, inputId]));
        return alive(row) ? row.state : undefined;
      }),
      compareAndSet: (inputId, expected, next) => transact('readwrite', async (sessions, sends) => {
        const session: StoredSession | undefined = await result(sessions.get(sessionId));
        if (!alive(session)) return false;
        const row: StoredSend | undefined = await result(sends.get([sessionId, inputId]));
        if ((alive(row) ? row.state.phase : undefined) !== expected) return false;
        if (next.phase === 'pressing' && session.requiresOwnerSend && row?.request?.origin.by === 'rule') return false;
        const retain = next.phase !== 'settled' || next.delivery.disposition === 'uncertain';
        const request = retain ? row?.request ?? (draft?.inputId === inputId ? draft : undefined) : undefined;
        const firstQuestionKey = next.phase === 'prepared' ? session.firstQuestionKey : row?.firstQuestionKey;
        await result(sends.put({ sessionId, inputId, state: next, request, firstQuestionKey, expiresAt: expiry() } satisfies StoredSend));
        const ownerSent = next.phase === 'settled' && next.delivery.disposition === 'applied'
          && row?.request?.origin.by === 'owner' && firstQuestionKey === session.firstQuestionKey;
        await result(sessions.put({ ...session, requiresOwnerSend: ownerSent ? undefined : session.requiresOwnerSend, expiresAt: expiry() }));
        return true;
      }),
    }),
  };
}
