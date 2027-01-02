import type { KeptGuard, KeptStore } from '@sentropic/site-header/kept';
import type { PreparedComment, PreparedCreate } from './reader-comments.ts';

export const OUTBOX_PREFIX = 'pages-comment:';
export const OUTBOX_MAX_COMMENTS = 50;
export const OUTBOX_MAX_BODY_BYTES = 8192;
export const OUTBOX_AUTO_SEND_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;
export const OUTBOX_RETRY_DELAY_MS = 30_000;
export const OUTBOX_REQUEST_TIMEOUT_MS = 20_000;

export type OutboxStatus = 'waiting' | 'refused' | 'stale';
export type OutboxRecord = PreparedComment & {
  id: string;
  person: string;
  pageTitle: string;
  createdAt: number;
  status: OutboxStatus;
  refusalCode?: string;
  commentBody?: string;
};

export type OutboxSnapshot = {
  items: OutboxRecord[];
  hidden: boolean;
  sessionEnded: boolean;
};

type Receipt = Record<string, unknown> & { hash: string };
export type SendStepOutcome =
  | { kind: 'ok'; json?: Receipt }
  | { kind: 'waiting' }
  | { kind: 'unauthorized' }
  | { kind: 'person_mismatch' }
  | { kind: 'refused'; stripAccess: boolean; code?: string };

export function buildCreateCommentBody(
  template: PreparedCreate['commentTemplate'], annotationId: string, annotationHash: string, threadHash: string,
): string {
  return JSON.stringify({
    scope: template.scope,
    content: {
      threadId: template.threadId,
      commentId: template.commentId,
      parentCommentId: null,
      structureRevision: { id: template.threadId, hash: threadHash },
      annotationPin: { annotationId, revisionHash: annotationHash },
      body: template.body,
      provenance: template.provenance,
    },
    decisionRef: template.decisionRef,
    expected: template.expected,
    idempotencyKey: template.idempotencyKey,
  });
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  const err = await response.json().catch(() => null) as { code?: string; error?: { code?: string } } | null;
  return err?.code ?? err?.error?.code;
}

export async function checkConflictLanded(
  record: OutboxRecord,
  verify: () => Promise<boolean>,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<SendStepOutcome> {
  const mount = `/api/comments/${encodeURIComponent(record.pageId)}`;
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    if (!await verify()) return { kind: 'person_mismatch' };
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    let response: Response;
    try {
      response = await fetchFn(`${mount}/threads/${encodeURIComponent(record.threadId)}/comments?${params}`, {
        credentials: 'same-origin',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'x-pages-release': record.releaseId, 'x-pages-person': record.person },
      });
    } catch { return { kind: 'waiting' }; }
    if (!response.ok) {
      const code = await readErrorCode(response);
      if (response.status === 403 && code === 'person_mismatch') return { kind: 'person_mismatch' };
      if (response.status === 401) return { kind: 'unauthorized' };
      if (response.status === 408 || response.status === 429 || response.status >= 500) return { kind: 'waiting' };
      return { kind: 'refused', stripAccess: response.status === 403 || response.status === 404, code: code ?? 'conflict' };
    }
    const page = await response.json().catch(() => null) as { records?: Array<{ kind?: string; commentId?: string }>; nextCursor?: unknown } | null;
    if (!page || !Array.isArray(page.records)) return { kind: 'waiting' };
    if (page.records.some((entry) => entry?.kind === 'comment-revision' && entry.commentId === record.commentId)) {
      return { kind: 'ok' };
    }
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor)) {
      return { kind: 'refused', stripAccess: false, code: 'conflict' };
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function sendOutboxRecord(
  record: OutboxRecord,
  verify: () => Promise<boolean>,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  saveCommentBody: (body: string) => Promise<boolean>,
  readerId?: string,
): Promise<SendStepOutcome> {
  const mount = `/api/comments/${encodeURIComponent(record.pageId)}`;
  const postRaw = async (tail: string, body: string): Promise<SendStepOutcome> => {
    if (!await verify()) return { kind: 'person_mismatch' };
    let response: Response;
    try {
      response = await fetchFn(mount + tail, {
        method: 'POST',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', 'x-pages-release': record.releaseId, 'x-pages-person': record.person,
          ...(readerId ? { 'x-pages-reader': readerId } : {}) },
        body,
      });
    } catch { return { kind: 'waiting' }; }
    if (response.ok) {
      const json = await response.json().catch(() => null) as Record<string, unknown> | null;
      const hash = json?.hash;
      return typeof hash === 'string' && hash ? { kind: 'ok', json: { ...json, hash } } : { kind: 'waiting' };
    }
    const code = await readErrorCode(response);
    if (response.status === 403 && code === 'person_mismatch') return { kind: 'person_mismatch' };
    if (response.status === 401) return { kind: 'unauthorized' };
    if (response.status === 408 || response.status === 429 || response.status >= 500) return { kind: 'waiting' };
    if (response.status === 409) return checkConflictLanded(record, verify, fetchFn, timeoutMs);
    return { kind: 'refused', stripAccess: response.status === 403 || response.status === 404, code };
  };
  if (record.kind === 'reply') return postRaw('/', record.commentBody);
  const annotation = await postRaw('/annotations', record.annotationBody);
  if (annotation.kind !== 'ok' || !annotation.json) return annotation;
  const thread = await postRaw('/threads', record.threadBody);
  if (thread.kind !== 'ok' || !thread.json) return thread;
  const body = record.commentBody ?? buildCreateCommentBody(
    record.commentTemplate, record.annotationId, annotation.json.hash, thread.json.hash,
  );
  if (!record.commentBody && !await saveCommentBody(body)) return { kind: 'waiting' };
  return postRaw('/', body);
}

export type OutboxGuard = KeptGuard;
export type OutboxKeptStore = KeptStore;

export interface CommentOutboxOptions {
  kept: KeptStore;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
  retryDelayMs?: number;
  isVisible?: () => boolean;
  onChange?: (state: OutboxSnapshot) => void;
  readerId?: (record: OutboxRecord) => string | undefined;
  onSent?: (record: OutboxRecord, receipt?: Record<string, unknown>) => void;
  onUnauthorized?: () => void;
  onPersonMismatch?: () => void;
}

function refusedRecord(record: OutboxRecord, stripAccess: boolean, code?: string): OutboxRecord {
  if (!stripAccess) return { ...record, status: 'refused', refusalCode: code };
  return record.kind === 'create'
    ? { ...record, status: 'refused', refusalCode: code, pageTitle: '', quote: undefined }
    : { ...record, status: 'refused', refusalCode: code, pageTitle: '' };
}

async function sweepOutboxEntries(kept: KeptStore, guard: KeptGuard, nowMs: number): Promise<OutboxRecord[]> {
  const entries = await kept.listTexts<OutboxRecord>(guard);
  const loaded: OutboxRecord[] = [];
  for (const { key, value } of entries) {
    if (!key.startsWith(OUTBOX_PREFIX)) continue;
    if (nowMs - value.createdAt >= OUTBOX_EXPIRE_MS) { await kept.deleteText(key, guard); continue; }
    if (value.status === 'waiting' && nowMs - value.createdAt > OUTBOX_AUTO_SEND_MS) {
      const stale: OutboxRecord = { ...value, status: 'stale' };
      await kept.putText(key, stale, guard);
      loaded.push(stale);
    } else loaded.push(value);
  }
  loaded.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return loaded;
}

async function ownerValidForRequest(
  kept: KeptStore, record: OutboxRecord, guard: KeptGuard, nowMs: number, sessionEndsAt: number | null,
): Promise<'ok' | 'expired' | 'mismatch'> {
  if (sessionEndsAt !== null && nowMs >= sessionEndsAt) { await kept.clearCopies(); return 'expired'; }
  const owner = await kept.owner();
  if (!owner || owner.person !== record.person || owner.generation !== guard.generation) return 'mismatch';
  if (owner.sessionEndsAt !== null && nowMs >= owner.sessionEndsAt) { await kept.clearCopies(); return 'expired'; }
  return 'ok';
}

export function createCommentOutbox(options: CommentOutboxOptions) {
  const { kept } = options;
  const fetchFn = options.fetch ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? OUTBOX_REQUEST_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? OUTBOX_RETRY_DELAY_MS;
  const isVisible = options.isVisible ?? (() => typeof document === 'undefined' || document.visibilityState === 'visible');
  let activePerson: string | null = null, generation: number | null = null, sessionEndsAt: number | null = null;
  let hidden = false, sessionEnded = false, draining = false, drainAgain = false, disposed = false;
  let suspended = false, syncTurn = 0;
  let items: OutboxRecord[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const inFlight = new Set<string>();
  const clearRetry = () => { clearTimeout(retryTimer); retryTimer = undefined; };
  const emit = () => { if (!disposed) options.onChange?.({ items: [...items], hidden, sessionEnded }); };
  const scheduleRetry = () => {
    if (disposed || hidden || !isVisible() || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => { retryTimer = undefined; void drain(); }, retryDelayMs);
  };
  const currentGuard = (): KeptGuard | null => (activePerson && generation !== null ? { person: activePerson, generation } : null);
  const hide = (expired: boolean) => { hidden = true; if (expired) sessionEnded = true; clearRetry(); emit(); };
  const resetEmpty = () => { activePerson = null; generation = null; sessionEndsAt = null; items = []; hidden = false; sessionEnded = false; emit(); };
  async function verifyBeforeRequest(record: OutboxRecord, guard: KeptGuard): Promise<boolean> {
    if (disposed || hidden || activePerson !== record.person || generation !== guard.generation) return false;
    const verdict = await ownerValidForRequest(kept, record, guard, now(), sessionEndsAt);
    if (disposed || hidden || activePerson !== record.person || generation !== guard.generation) return false;
    if (verdict === 'ok') return true;
    hide(verdict === 'expired');
    return false;
  }
  async function refresh(guard: KeptGuard) {
    const next = await sweepOutboxEntries(kept, guard, now());
    if (activePerson !== guard.person || generation !== guard.generation) return [];
    items = next;
    emit();
    return next;
  }
  async function sendOne(record: OutboxRecord, guard: KeptGuard) {
    if (inFlight.has(record.id)) return 'waiting' as const;
    const age = now() - record.createdAt;
    if (age >= OUTBOX_EXPIRE_MS) {
      await kept.deleteText(OUTBOX_PREFIX + record.id, guard);
      items = items.filter((item) => item.id !== record.id); emit();
      return 'expired' as const;
    }
    if (age > OUTBOX_AUTO_SEND_MS) {
      const stale: OutboxRecord = { ...record, status: 'stale' };
      await kept.putText(OUTBOX_PREFIX + record.id, stale, guard);
      items = items.map((item) => item.id === record.id ? stale : item); emit();
      return 'stale' as const;
    }
    inFlight.add(record.id);
    try {
      const saveBody = async (commentBody: string) => {
        if (await kept.putText(OUTBOX_PREFIX + record.id, { ...record, commentBody }, guard) !== 'written') return false;
        record.commentBody = commentBody;
        return true;
      };
      const outcome = await sendOutboxRecord(record, () => verifyBeforeRequest(record, guard), fetchFn, timeoutMs, saveBody, options.readerId?.(record));
      if (outcome.kind === 'ok') {
        await kept.deleteText(OUTBOX_PREFIX + record.id, guard); kept.notifyTextsChanged(guard.generation);
        items = items.filter((item) => item.id !== record.id); emit();
        if (currentGuard()?.generation === guard.generation && activePerson === guard.person) options.onSent?.(record, outcome.json);
        return 'sent' as const;
      }
      if (outcome.kind === 'refused') {
        const next = refusedRecord(record, outcome.stripAccess, outcome.code);
        await kept.putText(OUTBOX_PREFIX + record.id, next, guard); kept.notifyTextsChanged(guard.generation);
        items = items.map((item) => item.id === record.id ? next : item); emit();
        return 'refused' as const;
      }
      if (outcome.kind === 'unauthorized') { await kept.clearCopies(); hide(true); options.onUnauthorized?.(); return 'unauthorized' as const; }
      if (outcome.kind === 'person_mismatch') {
        if (activePerson === guard.person && generation === guard.generation && !sessionEnded) { hide(false); options.onPersonMismatch?.(); }
        return 'person_mismatch' as const;
      }
      return 'waiting' as const;
    } finally { inFlight.delete(record.id); }
  }
  async function drain(): Promise<void> {
    const guard = currentGuard();
    if (disposed || hidden || !guard || !kept.isInstalled()) return;
    if (draining) { drainAgain = true; return; }
    draining = true; clearRetry();
    try {
      const pending = await refresh(guard);
      let anyWaiting = false;
      for (const record of pending) {
        if (disposed || hidden || record.status !== 'waiting') continue;
        const result = await sendOne(record, guard);
        if (result === 'unauthorized' || result === 'person_mismatch') break;
        if (result === 'waiting') anyWaiting = true;
      }
      if (anyWaiting && !hidden && !disposed) scheduleRetry();
    } finally {
      draining = false;
      if (drainAgain && !hidden && !disposed) { drainAgain = false; void drain(); }
    }
  }
  async function checkState() {
    const person = activePerson;
    const knownGeneration = generation;
    if (disposed || !kept.isInstalled() || !person) return;
    const state = await kept.checkState();
    if (activePerson !== person || generation !== knownGeneration) return;
    if (!state?.owner || state.owner.person !== activePerson) { items = []; hide(false); return; }
    if (state.owner.generation !== generation) {
      generation = state.owner.generation;
      sessionEndsAt = state.owner.sessionEndsAt;
      sessionEnded = false;
      hidden = state.expired;
      await refresh({ person: activePerson, generation });
    }
    if (state.expired) hide(true);
  }
  const stopListening = kept.onChange((event) => {
    if (disposed) return;
    if (event.type === 'erased' || (event.type === 'person-changed' && event.person !== activePerson)) { items = []; hide(false); return; }
    const guard = currentGuard();
    if (event.type === 'texts-changed' && guard && !hidden) void refresh(guard);
  });
  return {
    isInstalled: () => kept.isInstalled(),
    hasPending: () => !hidden && items.length > 0,
    snapshot: (): OutboxSnapshot => ({ items: [...items], hidden, sessionEnded }),
    async sync(account: { person?: string; displayName?: string; sessionEndsAt?: number } | null) {
      const turn = ++syncTurn;
      suspended = false;
      clearRetry();
      if (!kept.isInstalled() || !account?.person) return resetEmpty();
      const synced = await kept.syncOwner({ person: account.person, displayName: account.displayName, sessionEndsAt: account.sessionEndsAt });
      if (turn !== syncTurn || disposed) return;
      activePerson = account.person; sessionEndsAt = account.sessionEndsAt ?? null;
      if (!synced) { generation = null; items = []; hidden = false; sessionEnded = false; emit(); return; }
      generation = synced.generation; sessionEnded = synced.expired; hidden = synced.expired;
      await refresh({ person: activePerson, generation });
      if (!hidden) await drain();
    },
    async enqueueAndSend(prepared: PreparedComment, pageTitle: string): Promise<'sent' | 'waiting' | 'refused' | 'fallback' | 'stale'> {
      const guard = currentGuard();
      if (suspended) return 'stale';
      if (kept.needsErase()) return 'fallback';
      if (!kept.isInstalled() || !guard) return 'fallback';
      if (prepared.person !== guard.person) return 'stale';
      if (new TextEncoder().encode(prepared.text).length > OUTBOX_MAX_BODY_BYTES) throw new Error('body_too_large');
      if (sessionEndsAt !== null && now() >= sessionEndsAt) { await kept.clearCopies(); hide(true); return 'stale'; }
      await refresh(guard);
      if (suspended || activePerson !== guard.person || generation !== guard.generation) return 'stale';
      const record: OutboxRecord = { ...prepared, id: prepared.commentId, person: guard.person, pageTitle, createdAt: now(), status: 'waiting' };
      const written = await kept.putText(OUTBOX_PREFIX + record.id, record, guard, OUTBOX_MAX_COMMENTS);
      if (written === 'refused') return 'fallback';
      if (written === 'stale') { items = []; hide(false); return 'stale'; }
      items = [...items, record]; kept.notifyTextsChanged(guard.generation); emit();
      const result = await sendOne(record, guard);
      if (result === 'waiting') { scheduleRetry(); return 'waiting'; }
      if (result === 'unauthorized' || result === 'person_mismatch') return 'waiting';
      return result === 'sent' ? 'sent' : 'refused';
    },
    drain,
    onOnline() { if (!hidden) void drain(); },
    async onVisibilityChange(visible: boolean) { if (!visible) return clearRetry(); await checkState(); if (!hidden) await drain(); },
    async onPageShow() { await checkState(); if (!hidden) await drain(); },
    async markUnauthorized() { if (!kept.isInstalled()) return; await kept.clearCopies(); hide(true); },
    async remove(id: string) {
      const guard = currentGuard();
      if (!guard) return;
      await kept.deleteText(OUTBOX_PREFIX + id, guard); kept.notifyTextsChanged(guard.generation);
      items = items.filter((item) => item.id !== id); emit();
    },
    clearLocal() { ++syncTurn; suspended = true; clearRetry(); resetEmpty(); },
    dispose() { disposed = true; clearRetry(); stopListening(); },
  };
}
export type CommentOutbox = ReturnType<typeof createCommentOutbox>;
