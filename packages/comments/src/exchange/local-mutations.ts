import { compareText, byCreation } from './yaml-writer.js';
import { flatten, type LocatedMessage } from './merge.js';
import type { LocalComments, LocalCommentsOptions } from './local-types.js';
import { uuid, type Entry } from './local-storage.js';
import { EXCHANGE_LIMITS, type ExchangeChoice, type ExchangeMessage, type ExchangePlace } from './types.js';
import { fail } from './validation.js';

type Records = ReturnType<typeof flatten>;
type Commit = (entry: Entry, records: Records, ids: string[]) => void;
type Mutations = Pick<LocalComments, 'create' | 'reply' | 'edit' | 'remove' | 'setState' | 'answer'>;
const nextRev = (rev: number) => Math.min(rev + 1, EXCHANGE_LIMITS.rev);

export function localMutations(
  sync: () => Entry, personName: () => string | null, commit: Commit,
  random: NonNullable<LocalCommentsOptions['random']>, now: () => Date,
): Mutations {
  const date = () => now().toISOString();

  function newId(records: Records): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = uuid(random);
      if (!records.threads.has(id) && !records.messages.has(id)) return id;
    }
    return fail('id', 'duplicate');
  }

  function newThread(records: Records, place: ExchangePlace, version?: string) {
    const thread = {
      id: newId(records), created: date(), state: 'open' as const, rev: 1, place,
      ...(version === undefined ? {} : { version }),
    };
    records.threads.set(thread.id, thread);
    return thread;
  }

  function append(entry: Entry, records: Records, thread: string, text: string, choice?: ExchangeChoice[]): ExchangeMessage {
    const name = personName();
    if (!name) return fail('name', 'no-right');
    const message: ExchangeMessage = {
      id: newId(records), name, key: entry.key, created: date(), rev: 1,
      ...(choice?.length ? { choice } : {}), ...(text ? { text } : {}),
    };
    records.messages.set(message.id, { thread, message });
    commit(entry, records, [thread, message.id]);
    return message;
  }

  function openThread(records: Records, id: string) {
    const thread = records.threads.get(id);
    if (!thread || thread.state !== 'open') return fail('thread', 'no-right');
    return thread;
  }

  function ownMessage(entry: Entry, records: Records, id: string): LocatedMessage & { message: ExchangeMessage } {
    const item = records.messages.get(id);
    if (!item || 'deleted' in item.message || item.message.key !== entry.key || item.message.agent)
      return fail('message', 'no-right');
    openThread(records, item.thread);
    return { thread: item.thread, message: item.message };
  }

  function edit(entry: Entry, records: Records, item: LocatedMessage & { message: ExchangeMessage },
    text: string, choice = item.message.choice): ExchangeMessage {
    const { text: _previousText, choice: _previousChoice, ...previous } = item.message;
    if (text === '' && !choice?.length) fail('text');
    const message: ExchangeMessage = { ...previous, rev: nextRev(previous.rev), edited: date(),
      ...(choice?.length ? { choice } : {}), ...(text ? { text } : {}) };
    records.messages.set(message.id, { thread: item.thread, message });
    commit(entry, records, [item.thread, message.id]);
    return message;
  }

  return {
    create(place, text) {
      const entry = sync();
      const records = flatten(entry.file);
      const thread = newThread(records, place, entry.file.document.version);
      return { ...thread, messages: [append(entry, records, thread.id, text)] };
    },
    reply(threadId, text) {
      const entry = sync();
      const records = flatten(entry.file);
      return append(entry, records, openThread(records, threadId).id, text);
    },
    edit(messageId, text) {
      const entry = sync();
      const records = flatten(entry.file);
      return edit(entry, records, ownMessage(entry, records, messageId), text);
    },
    remove(messageId) {
      const entry = sync();
      const records = flatten(entry.file);
      const { thread } = ownMessage(entry, records, messageId);
      records.messages.set(messageId, { thread, message: { id: messageId, deleted: true } });
      commit(entry, records, [thread, messageId]);
    },
    setState(threadId, state) {
      const entry = sync();
      const records = flatten(entry.file);
      const thread = records.threads.get(threadId);
      if (!thread) return fail('thread');
      if (thread.state === state) return;
      records.threads.set(threadId, { ...thread, state, rev: nextRev(thread.rev) });
      commit(entry, records, [threadId]);
    },
    answer(questionId, optionIds, text, view) {
      const entry = sync();
      if (view.id !== entry.file.document.id) return fail('document.id', 'other-document');
      const passage = view.passage(questionId);
      if (passage?.part !== 'question' || passage.removed) return fail('question');
      const choice = (passage.options ?? []).filter(option => optionIds.includes(option.id))
        .map(option => ({ id: option.id, words: option.label }));
      if (choice.length !== optionIds.length || (passage.options?.length && !choice.length) ||
          (choice.length > 1 && passage.several !== true)) return fail('choice');
      const version = view.version ?? undefined;
      const records = flatten(entry.file);
      const threads = [...records.threads.values()].filter(thread => thread.version === version &&
        thread.place.kind === 'block' && thread.place.block === questionId).sort(byCreation);
      const threadIds = new Set(threads.map(thread => thread.id));
      const prior = [...records.messages.values()].filter(item => threadIds.has(item.thread) &&
        !('deleted' in item.message) && !item.message.agent && item.message.key === entry.key &&
        (!passage.options?.length || item.message.choice)).map(item => ({ ...item, message: item.message as ExchangeMessage }))
        .sort((a, b) => compareText(b.message.edited ?? b.message.created, a.message.edited ?? a.message.created)
          || compareText(b.message.id, a.message.id))[0];
      if (prior) {
        openThread(records, prior.thread);
        return edit(entry, records, prior, text, choice);
      }
      const open = threads.find(thread => thread.state === 'open');
      if (!open && threads.length) return fail('thread', 'no-right');
      const thread = open ?? newThread(records, {
        kind: 'block', block: questionId, quote: passage.words, label: passage.label,
      }, version);
      return append(entry, records, thread.id, text, choice);
    },
  };
}
