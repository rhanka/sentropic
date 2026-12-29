import type { CatalogueRow } from '../../catalogue/read-model.ts';

/** A text that left, or that waits for control: until its end is known the field holds it alone, and nobody changes it. */
export interface Sent {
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
export interface Draft { text: string; sent?: Sent; /** The person took back a text that may have arrived: it is said until a text arrives. */ unsure?: boolean }
export interface Drafts { readonly conversation: Draft; readonly terminal: Draft }

/**
 * `lose` receives a text whose session closed: it is for no other one, and it stays with the person.
 * The texts that were not sent, for each session: leaving one for another, or for the list, loses none.
 * They stay in the memory of this page only, and leave it with the session, its share or the account.
 */
export function draftBook(lose: (text: string) => void = () => {}) {
  const kept = new Map<string, Drafts & { readonly run: string }>();
  const key = (nodeId: string, sid: string) => JSON.stringify([nodeId, sid]);
  return {
    of(nodeId: string, { sid, generation, incarnation, shareRevision }: CatalogueRow): Drafts {
      const run = JSON.stringify([generation, incarnation, shareRevision]);
      const found = kept.get(key(nodeId, sid));
      // The same session can come back with another run or another share: this text was not for it.
      if (found?.run === run) return found;
      if (found?.conversation.text) lose(found.conversation.text);
      const fresh = { run, conversation: { text: '' }, terminal: { text: '' } };
      kept.set(key(nodeId, sid), fresh);
      return fresh;
    },
    /** Also takes the texts out of the fields that show them. */
    forget(nodeId: string, sid: string) {
      const found = kept.get(key(nodeId, sid));
      if (found) {
        if (found.conversation.text) lose(found.conversation.text);
        found.conversation.text = found.terminal.text = '';
        found.conversation.sent = found.conversation.unsure = undefined;
      }
      kept.delete(key(nodeId, sid));
    },
    clear() { kept.clear(); },
  };
}
