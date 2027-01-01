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
  markLeft(text: string, afterKey?: string, wasEmpty?: boolean): Promise<boolean> | undefined;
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
  let anchored = false;
  if (restored.afterDigest) {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (await messageKeyDigest(messages[index].key) === restored.afterDigest) {
        start = index + 1;
        anchored = true;
        break;
      }
    }
  }
  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    if (userTextOf(message) !== want) continue;
    if (anchored || restored.wasEmpty) {
      if (message.createdAt === undefined || message.createdAt >= restored.leftAt - CLOCK_SKEW_MS) return true;
    } else if (message.createdAt !== undefined && message.createdAt >= restored.leftAt) {
      return true;
    }
  }
  return false;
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

/**
 * `lose` receives a text whose session closed: it is for no other one, and it stays with the person.
 * The texts that were not sent, for each session: leaving one for another, or for the list, loses none.
 * They stay in the memory of this page only, and leave it with the session, its share or the account.
 */
export function draftBook(lose: (text: string, from: Kept) => void = () => {}) {
  const kept = new Map<string, Kept>();
  const runOf = ({ generation, incarnation, shareRevision }: CatalogueRow) => JSON.stringify([generation, incarnation, shareRevision]);
  const follow = (one: Kept, row: SessionRow) => {
    one.row = row;
    if (titled(row)) one.named = row;
  };
  const key = (nodeId: string, sid: string) => JSON.stringify([nodeId, sid]);
  return {
    of(nodeId: string, row: CatalogueRow): Drafts {
      const found = kept.get(key(nodeId, row.sid));
      // The same session can come back with another run or another share: this text was not for it.
      if (found && runOf(found.row) === runOf(row)) { follow(found, row); return found; }
      if (found?.conversation.text) lose(found.conversation.text, found);
      const fresh = { nodeId, row, named: row, conversation: { text: '' }, terminal: { text: '' } };
      kept.set(key(nodeId, row.sid), fresh);
      return fresh;
    },
    /** Also takes the texts out of the fields that show them. */
    forget(nodeId: string, sid: string) {
      const found = kept.get(key(nodeId, sid));
      if (found) {
        if (found.conversation.text) lose(found.conversation.text, found);
        found.conversation.text = found.terminal.text = '';
        found.conversation.files = found.conversation.fileError = undefined;
        found.conversation.sent = found.conversation.unsure = found.conversation.deliveries = undefined;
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
    clear() { kept.clear(); },
  };
}
