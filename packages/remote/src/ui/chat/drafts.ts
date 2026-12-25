import type { CatalogueRow } from '../../catalogue/read-model.ts';

/** What a person wrote in a field and has not sent. */
export interface Draft { text: string }
export interface Drafts { readonly conversation: Draft; readonly terminal: Draft }

/**
 * The texts that were not sent, for each session: leaving one for another, or for the list, loses none.
 * They stay in the memory of this page only, and leave it with the session, its share or the account.
 */
export function draftBook() {
  const kept = new Map<string, Drafts & { readonly run: string }>();
  const key = (nodeId: string, sid: string) => JSON.stringify([nodeId, sid]);
  return {
    of(nodeId: string, { sid, generation, incarnation, shareRevision }: CatalogueRow): Drafts {
      const run = JSON.stringify([generation, incarnation, shareRevision]);
      const found = kept.get(key(nodeId, sid));
      // The same session can come back with another run or another share: this text was not for it.
      if (found?.run === run) return found;
      const fresh = { run, conversation: { text: '' }, terminal: { text: '' } };
      kept.set(key(nodeId, sid), fresh);
      return fresh;
    },
    /** Also takes the texts out of the fields that show them. */
    forget(nodeId: string, sid: string) {
      const found = kept.get(key(nodeId, sid));
      if (found) found.conversation.text = found.terminal.text = '';
      kept.delete(key(nodeId, sid));
    },
    hasDrafts() { return [...kept.values()].some(({ conversation, terminal }) => conversation.text || terminal.text); },
    clear() { kept.clear(); },
  };
}
