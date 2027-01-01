import type { CatalogueRow } from '../../catalogue/read-model.ts';
import { CLOCK_SKEW_MS, type KeptGuard, type KeptStore } from '../../../../site-header/src/kept.ts';
import { titled } from '../catalogue/naming.ts';
import type { SessionRow } from '../catalogue/naming.ts';
import type { Delivery } from './delivery.ts';
import type { DraftFile, FileReason } from './files.ts';
import type { Message } from './model.ts';

export const REMOTE_PENDING_SIGNOUT_KEY = 'sentropic:remote:pending-signout';
export const REMOTE_DRAFT_PREFIX = 'remote-draft:';
export const REMOTE_DRAFT_MAX_BYTES = 8192;
export const REMOTE_DRAFT_MAX_SESSIONS = 20;
export const REMOTE_DRAFT_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;
export const REMOTE_DRAFT_DEBOUNCE_MS = 500;

const utf8 = new TextEncoder();
async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', utf8.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
export async function remotePersonMark(tenantId: string, userId: string): Promise<string> {
  return (await sha256Hex('remote-person/v1:' + JSON.stringify([tenantId, userId]))).slice(0, 16);
}
export function sessionDigest(
  nodeId: string,
  row: Pick<CatalogueRow, 'sid' | 'generation' | 'incarnation' | 'shareRevision'>,
): Promise<string> {
  return sha256Hex(JSON.stringify([
    'remote-session/v1', nodeId, row.sid, row.generation ?? null, row.incarnation ?? null, row.shareRevision ?? null,
  ]));
}
export async function messageKeyDigest(key: string): Promise<string> {
  return (await sha256Hex('remote-turn/v1:' + key)).slice(0, 16);
}

export interface KeptMessageRecord {
  readonly digest: string;
  readonly text: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly state: 'draft' | 'left';
  readonly leftAt?: number;
  readonly afterDigest?: string;
  readonly wasEmpty?: boolean;
  readonly windowId: string;
}
export interface RestoredLeft {
  readonly text: string;
  readonly leftAt: number;
  readonly afterDigest?: string;
  readonly wasEmpty?: boolean;
}
export interface DraftPersistence {
  edited(text: string): void;
  markLeft(text: string, afterKey?: string, wasEmpty?: boolean, signal?: AbortSignal): Promise<boolean> | undefined;
  settled(outcome: 'applied' | 'refused' | 'cleared', remainingText: string): void;
}

/** A text that left, or that waits for control: until its end is known the field holds it alone, and nobody changes it. */
export interface Sent {
  /** Control epoch under which the attachment text may have left. */
  fileEpoch?: number;
  /** It may have arrived. Without this, it is on its way. */
  doubt?: boolean;
  /** Why the workstation refused the last retry. */
  why?: string;
  /** The reading of the conversation in which it left: only a live message of the same one shows that it arrived. */
  place?: object;
  /** Such a message came before the answer of the site. */
  shown?: boolean;
}
/** What a person wrote in a field and has not sent, or what left it without an answer. */
export interface Draft {
  text: string;
  files?: DraftFile[];
  fileError?: FileReason;
  sent?: Sent;
  /** The person took back a text that may have arrived: it is said until a text arrives. */
  unsure?: boolean;
  deliveries?: Delivery[];
  /** A kept draft restored after restart; cleared on first edit or send. */
  restoredDraft?: string;
  /** A text marked left before restart; stays until confirmed in the thread, edited, or sent. */
  restoredLeft?: RestoredLeft;
  /** Persistence hooks bound only to conversation drafts. */
  kept?: DraftPersistence;
}
export interface Drafts { readonly conversation: Draft; readonly terminal: Draft }
/** The session of these texts: its last row, and the last one that gave it a title. */
interface Kept extends Drafts {
  readonly nodeId: string;
  row: SessionRow;
  named: SessionRow;
  digest?: string;
  digestPromise?: Promise<string>;
}

const userTextOf = (message: Message): string | undefined => {
  if (message.role !== 'user' || message.blocks.some((block) => block.type === 'text' && block.cut)) return undefined;
  return message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('').trim();
};

/** Checks whether a restored left message already appears in the live thread after its send moment. */
export async function arrivedInThread(messages: readonly Message[], restored: RestoredLeft): Promise<boolean> {
  const want = restored.text.trim();
  if (!want) return false;
  let start = 0;
  if (restored.afterDigest) {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (await messageKeyDigest(messages[index].key) === restored.afterDigest) {
        start = index + 1;
        break;
      }
    }
  }
  if (start === 0 && (restored.afterDigest || !restored.wasEmpty)) return false;
  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    if (userTextOf(message) !== want) continue;
    if (message.createdAt === undefined || message.createdAt >= restored.leftAt - CLOCK_SKEW_MS) return true;
  }
  return false;
}

/** Check a restored text again only when the thread or the restored record changes. */
export function restoredArrivalCheck() {
  let last: { record: RestoredLeft; messages: readonly { key: string; version: string }[] } | undefined;
  return (messages: readonly Message[], record: RestoredLeft) => {
    if (last?.record === record && last.messages.length === messages.length &&
        last.messages.every(({ key, version }, index) => key === messages[index].key && version === messages[index].version)) return;
    const check = last = { record, messages: messages.map(({ key, version }) => ({ key, version })) };
    return arrivedInThread(messages, record).then((arrived) => last === check && arrived);
  };
}

/** A matching value alone cannot distinguish an append from a replacement with the same opening words. */
export function draftInput() {
  let append: { type: string; value: string } | undefined;
  return {
    before(input: HTMLTextAreaElement, { inputType, data, dataTransfer, isComposing }: InputEvent) {
      append = undefined;
      const end = input.value.length;
      if (isComposing || input.selectionStart !== end || input.selectionEnd !== end) return;
      const added = inputType === 'insertText' ? data
        : inputType === 'insertFromPaste' ? data ?? dataTransfer?.getData('text/plain')
        : inputType === 'insertLineBreak' || inputType === 'insertParagraph' ? '\n' : undefined;
      if (added) append = { type: inputType, value: input.value + added.replace(/\r\n?/g, '\n') };
    },
    after(input: HTMLTextAreaElement, event: InputEvent): boolean {
      const expected = append;
      append = undefined;
      return !event.isComposing && expected?.type === event.inputType && expected?.value === input.value;
    },
  };
}

const defaultSchedule = (delayMs: number, run: () => void) => {
  const timer = setTimeout(run, delayMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};
export function withinKeptTime<T>(
  run: (signal: AbortSignal) => Promise<T> | undefined,
  delayMs: number,
  schedule = defaultSchedule,
): Promise<T | undefined> | undefined {
  const controller = new AbortController();
  const operation = run(controller.signal);
  if (!operation) return;
  let cancel: () => void;
  const deadline = new Promise<undefined>((resolve) => {
    cancel = schedule(delayMs, () => { controller.abort(); resolve(undefined); });
  });
  return Promise.race([operation.catch(() => undefined), deadline]).finally(() => cancel());
}
export interface KeptDraftsOptions {
  readonly kept: KeptStore;
  readonly now?: () => number;
  readonly schedule?: (delayMs: number, callback: () => void) => () => void;
  readonly windowId?: string;
  readonly onExternalChange?: () => void;
}
/** Persists prepared Remote conversation texts in the shared kept store, per session digest. */
export function createKeptDrafts(options: KeptDraftsOptions) {
  const { kept } = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? defaultSchedule;
  const windowId = options.windowId ?? (globalThis.crypto?.randomUUID?.() ?? String(Math.random()));
  let guard: KeptGuard | null = null;
  let hidden = false;
  const records = new Map<string, KeptMessageRecord>();
  const dirty = new Map<string, { text: string; title: string; updatedAt: number; cancel?: () => void }>();
  const isActive = () => kept.isInstalled() && guard !== null && !hidden && !kept.needsErase();
  const acceptWrite = (updatedAt: number) => (existing: KeptMessageRecord | undefined) =>
    !existing || existing.updatedAt < updatedAt || (existing.updatedAt === updatedAt && existing.windowId === windowId);
  const clearDirty = () => { for (const item of dirty.values()) item.cancel?.(); dirty.clear(); };
  const dropLocal = (hide: boolean) => { clearDirty(); records.clear(); guard = null; hidden = hide; };
  const cancelDirty = (digest: string) => { dirty.get(digest)?.cancel?.(); dirty.delete(digest); };

  const writeRecord = async (record: KeptMessageRecord, current: KeptGuard, signal?: AbortSignal): Promise<boolean> => {
    if (utf8.encode(record.text).length > REMOTE_DRAFT_MAX_BYTES) return false;
    if (signal?.aborted || guard !== current || !isActive()) return false;
    const accepts = acceptWrite(record.updatedAt);
    const res = await kept.putText<KeptMessageRecord>(
      REMOTE_DRAFT_PREFIX + record.digest, record, current, REMOTE_DRAFT_MAX_SESSIONS,
      (existing) => guard === current && accepts(existing), signal,
    );
    if (res !== 'written' || guard !== current) return false;
    const existing = records.get(record.digest);
    if (!existing || existing.updatedAt <= record.updatedAt) records.set(record.digest, record);
    kept.notifyTextsChanged(current.generation);
    return true;
  };
  const dropRecord = async (digest: string, current: KeptGuard, updatedAt?: number): Promise<boolean> => {
    const existing = records.get(digest);
    if (!existing || updatedAt === undefined || existing.updatedAt <= updatedAt) records.delete(digest);
    const deleted = await kept.deleteText<KeptMessageRecord>(
      REMOTE_DRAFT_PREFIX + digest, current, updatedAt === undefined ? undefined : acceptWrite(updatedAt),
    );
    if (deleted) {
      const after = records.get(digest);
      if (after && (updatedAt === undefined || after.updatedAt <= updatedAt)) records.delete(digest);
      kept.notifyTextsChanged(current.generation);
    }
    return deleted;
  };
  async function refresh() {
    const current = guard;
    if (!current || !kept.isInstalled() || hidden) return;
    const entries = await kept.listTexts<KeptMessageRecord>(current);
    if (guard !== current || hidden) return;
    const t = now();
    records.clear();
    for (const { key, value } of entries) {
      if (!key.startsWith(REMOTE_DRAFT_PREFIX) || !value || typeof value.digest !== 'string' || typeof value.text !== 'string') continue;
      if (t - value.updatedAt >= REMOTE_DRAFT_EXPIRE_MS) { void kept.deleteText(key, current); continue; }
      records.set(value.digest, value);
    }
  }
  async function flushOne(digest: string): Promise<boolean> {
    const pending = dirty.get(digest);
    if (!pending) return false;
    cancelDirty(digest);
    if (!isActive()) return false;
    if (!pending.text.trim()) return dropRecord(digest, guard!, pending.updatedAt);
    return writeRecord({ digest, text: pending.text, title: pending.title, updatedAt: pending.updatedAt, state: 'draft', windowId }, guard!);
  }
  const stopListening = kept.onChange((event) => {
    if (event.type === 'erased' || (event.type === 'person-changed' && event.person !== guard?.person)) {
      dropLocal(true);
      options.onExternalChange?.();
    } else if (event.type === 'texts-changed' && isActive()) {
      void refresh().then(() => options.onExternalChange?.());
    }
  });
  return {
    isActive,
    get: (digest: string) => (hidden ? undefined : records.get(digest)),
    list: () => (hidden ? [] : [...records.values()]),
    hasWaiting: () => !hidden && (records.size > 0 || [...dirty.values()].some((item) => item.text.trim().length > 0)),
    async sync(person: string, sessionEndsAt?: number, signal?: AbortSignal) {
      clearDirty(); records.clear();
      if (!kept.isInstalled()) { guard = null; hidden = false; return null; }
      const synced = await kept.syncOwner({ person, sessionEndsAt }, signal);
      if (signal?.aborted) return null;
      if (!synced) { guard = null; hidden = false; return null; }
      guard = { person, generation: synced.generation };
      hidden = synced.expired;
      if (!hidden) await refresh();
      return synced;
    },
    async checkState() {
      const current = guard;
      if (!kept.isInstalled() || !current) return;
      const state = await kept.checkState();
      if (guard !== current) return;
      if (!state?.owner || state.owner.person !== current.person) { dropLocal(true); options.onExternalChange?.(); return; }
      if (state.owner.generation !== current.generation) {
        guard = { person: current.person, generation: state.owner.generation };
        hidden = state.expired;
        if (!hidden) await refresh(); else { clearDirty(); records.clear(); }
        options.onExternalChange?.();
      } else if (state.expired) { clearDirty(); records.clear(); hidden = true; options.onExternalChange?.(); }
    },
    scheduleEdit(digest: string, text: string, title: string) {
      if (!isActive()) return;
      cancelDirty(digest);
      const entry: { text: string; title: string; updatedAt: number; cancel?: () => void } = { text, title, updatedAt: now() };
      entry.cancel = schedule(REMOTE_DRAFT_DEBOUNCE_MS, () => { void flushOne(digest); });
      dirty.set(digest, entry);
    },
    flushAll: async () => { await Promise.all([...dirty.keys()].map(flushOne)); },
    markLeft(digest: string, text: string, title: string, afterKey?: string, wasEmpty?: boolean, signal?: AbortSignal): Promise<boolean> | undefined {
      if (!isActive() || !text.trim() || utf8.encode(text).length > REMOTE_DRAFT_MAX_BYTES) return undefined;
      cancelDirty(digest);
      const current = guard!, leftAt = now();
      return (async () => {
        const afterDigest = afterKey ? await messageKeyDigest(afterKey) : undefined;
        return writeRecord({
          digest, text, title, updatedAt: leftAt, state: 'left', leftAt,
          ...(afterDigest ? { afterDigest } : {}), ...(wasEmpty ? { wasEmpty: true } : {}), windowId,
        }, current, signal);
      })();
    },
    settle(digest: string, outcome: 'applied' | 'refused' | 'cleared', remainingText: string, title: string) {
      cancelDirty(digest);
      if (!isActive()) return;
      const current = guard!, updatedAt = now();
      if (outcome === 'cleared' || !remainingText.trim()) void dropRecord(digest, current, updatedAt);
      else void writeRecord({ digest, text: remainingText, title, updatedAt, state: 'draft', windowId }, current);
    },
    remove(digest: string, text: string) {
      if (dirty.get(digest)?.text === text) cancelDirty(digest);
      if (!isActive()) return;
      const current = guard!;
      const record = records.get(digest);
      if (record?.text === text) records.delete(digest);
      void kept.deleteText<KeptMessageRecord>(REMOTE_DRAFT_PREFIX + digest, current, (existing) =>
        existing?.text === text && (!record ||
          (existing.updatedAt === record.updatedAt && existing.windowId === record.windowId)),
      ).then((deleted) => { if (deleted) kept.notifyTextsChanged(current.generation); });
    },
    async markUnauthorized() { if (!kept.isInstalled()) return; clearDirty(); records.clear(); hidden = true; await kept.clearCopies(); },
    clearLocal: () => dropLocal(false),
    dispose() { dropLocal(true); stopListening(); },
  };
}
export type KeptDrafts = ReturnType<typeof createKeptDrafts>;

/**
 * `lose` receives a text whose session closed: it is for no other one, and it stays with the person.
 * The texts that were not sent, for each session: leaving one for another, or for the list, loses none.
 * They stay in the memory of this page only, and leave it with the session, its share or the account.
 */
export function draftBook(
  lose: (text: string, from: Kept, digest?: string | Promise<string>) => void = () => {},
  options: { readonly kept?: KeptDrafts; readonly titleOf?: (from: Kept) => string; readonly onHydrate?: () => void } = {},
) {
  const kept = new Map<string, Kept>();
  const runOf = ({ generation, incarnation, shareRevision }: CatalogueRow) => JSON.stringify([generation, incarnation, shareRevision]);
  const follow = (one: Kept, row: SessionRow) => {
    one.row = row;
    if (titled(row)) one.named = row;
  };
  const key = (nodeId: string, sid: string) => JSON.stringify([nodeId, sid]);
  const title = (one: Kept) => options.titleOf?.(one) ?? '';
  const giveBack = (one: Kept) => {
    if (!one.conversation.text) return;
    const digest = options.kept?.isActive() ? one.digest ?? ensureDigest(one, false) : undefined;
    lose(one.conversation.text, one, digest);
  };
  const applyRecord = (one: Kept, record: KeptMessageRecord): boolean => {
    if (one.conversation.text || one.conversation.sent) return false;
    one.conversation.text = record.text;
    if (record.state === 'left') {
      one.conversation.restoredDraft = undefined;
      one.conversation.restoredLeft = {
        text: record.text, leftAt: record.leftAt ?? record.updatedAt,
        ...(record.afterDigest ? { afterDigest: record.afterDigest } : {}),
        ...(record.wasEmpty ? { wasEmpty: true } : {}),
      };
    } else {
      one.conversation.restoredLeft = undefined;
      one.conversation.restoredDraft = record.title;
    }
    return true;
  };
  const ensureDigest = (one: Kept, hydrate: boolean): Promise<string> => one.digestPromise ??=
    sessionDigest(one.nodeId, one.row).then((digest) => {
      one.digest = digest;
      const stored = hydrate ? options.kept?.get(digest) : undefined;
      if (stored && applyRecord(one, stored)) options.onHydrate?.();
      return digest;
    }, (error) => { one.digestPromise = undefined; throw error; });
  const bind = (one: Kept) => {
    const store = options.kept;
    if (!store) return;
    // Only conversation drafts are persisted; terminal fields never touch kept storage.
    one.conversation.kept = {
      edited(text) {
        if (!store.isActive()) return;
        if (one.digest) store.scheduleEdit(one.digest, text, title(one));
        else void ensureDigest(one, false).then((d) => store.scheduleEdit(d, text, title(one)), () => {});
      },
      markLeft(text, afterKey, wasEmpty, signal) {
        if (!store.isActive()) return undefined;
        if (one.digest) return store.markLeft(one.digest, text, title(one), afterKey, wasEmpty, signal);
        return ensureDigest(one, false).then((d) => store.markLeft(d, text, title(one), afterKey, wasEmpty, signal) ?? false, () => false);
      },
      settled(outcome, remainingText) {
        if (!store.isActive()) return;
        if (one.digest) store.settle(one.digest, outcome, remainingText, title(one));
        else void ensureDigest(one, false).then((d) => store.settle(d, outcome, remainingText, title(one)), () => {});
      },
    };
    if (store.isActive() && !one.digest) void ensureDigest(one, true).catch(() => {});
  };
  return {
    of(nodeId: string, row: CatalogueRow, digest?: string): Drafts {
      const found = kept.get(key(nodeId, row.sid));
      // The same session can come back with another run or another share: this text was not for it.
      if (found && runOf(found.row) === runOf(row)) { follow(found, row); return found; }
      if (found) {
        giveBack(found);
      }
      const fresh: Kept = { nodeId, row, named: row, digest, conversation: { text: '' }, terminal: { text: '' } };
      bind(fresh);
      kept.set(key(nodeId, row.sid), fresh);
      return fresh;
    },
    hydrate(nodeId: string, row: CatalogueRow, record: KeptMessageRecord): boolean {
      const entry = this.of(nodeId, row, record.digest) as Kept;
      entry.digest = record.digest;
      return applyRecord(entry, record);
    },
    /** Also takes the texts out of the fields that show them. */
    forget(nodeId: string, sid: string) {
      const found = kept.get(key(nodeId, sid));
      if (found) {
        giveBack(found);
        found.conversation.text = found.terminal.text = '';
        found.conversation.files = found.conversation.fileError = undefined;
        found.conversation.sent = found.conversation.unsure = found.conversation.deliveries = undefined;
        found.conversation.restoredDraft = found.conversation.restoredLeft = undefined;
      }
      kept.delete(key(nodeId, sid));
    },
    /** The list of a workstation: a session that another run or share replaced leaves its text to `lose`, and so does one that a `whole` list has no more. */
    prune(nodeId: string, find: (sid: string) => CatalogueRow | undefined, whole: boolean) {
      for (const one of [...kept.values()].filter((entry) => entry.nodeId === nodeId)) {
        const row = find(one.row.sid);
        // It can be closed for a moment only: its text waits in its own field.
        if (row && runOf(row) === runOf(one.row)) follow(one, row);
        else if (row || whole) this.forget(nodeId, one.row.sid);
      }
    },
    dismiss(digest: string, text: string): boolean {
      let cleared = false;
      for (const one of kept.values()) {
        if (one.digest !== digest || one.conversation.text !== text) continue;
        one.conversation.text = '';
        one.conversation.sent = one.conversation.unsure = undefined;
        one.conversation.restoredDraft = one.conversation.restoredLeft = undefined;
        cleared = true;
      }
      return cleared;
    },
    hasWaiting() {
      return [...kept.values()].some((entry) => entry.conversation.text.trim().length > 0) || options.kept?.hasWaiting() === true;
    },
    clear() { kept.clear(); },
  };
}
