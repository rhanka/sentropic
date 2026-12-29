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
export interface Draft { text: string; sent?: Sent }
export interface Drafts { readonly conversation: Draft; readonly terminal: Draft }

type Run = Pick<CatalogueRow, 'generation' | 'incarnation' | 'shareRevision'>;

/**
 * The texts that were not sent, for each session: leaving one for another, or for the list, loses none.
 * They stay in the memory of this page only, and leave it with the session, its share or the account.
 */
export function draftBook() {
  const kept = new Map<string, Drafts & { readonly run: string }>();
  const runOf = ({ generation, incarnation, shareRevision }: Run) =>
    JSON.stringify([generation === undefined ? undefined : String(generation), incarnation, shareRevision]);
  const key = (nodeId: string, sid: string) => JSON.stringify([nodeId, sid]);
  return {
    of(nodeId: string, row: CatalogueRow): Drafts {
      const { sid } = row;
      const run = runOf(row);
      const found = kept.get(key(nodeId, sid));
      // The same session can come back with another run or another share: this text was not for it.
      if (found?.run === run) return found;
      const fresh = { run, conversation: { text: '' }, terminal: { text: '' } };
      kept.set(key(nodeId, sid), fresh);
      return fresh;
    },
    /** Also takes the texts out of the fields that show them. With `next`, these empty fields go on for that run. */
    forget(nodeId: string, sid: string, next?: Run) {
      const found = kept.get(key(nodeId, sid));
      kept.delete(key(nodeId, sid));
      if (!found) return;
      const { conversation, terminal } = found;
      conversation.text = terminal.text = '';
      conversation.sent = undefined;
      if (next) kept.set(key(nodeId, sid), { run: runOf(next), conversation, terminal });
    },
    clear() { kept.clear(); },
  };
}
