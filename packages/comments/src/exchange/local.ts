import { applyImport, planImport } from './import.js';
import { assemble, mergeExchange } from './merge.js';
import { localMutations } from './local-mutations.js';
import { entryStore, nameKey, storageKey } from './local-storage.js';
import type { LocalComments, LocalCommentsOptions } from './local-types.js';
import { makeShareable } from './places.js';
import { fail, string } from './validation.js';
import { readExchange } from './yaml-reader.js';

export function openLocalComments(options: LocalCommentsOptions): LocalComments {
  const document = { ...options.document };
  const { storage } = options;
  const store = entryStore(options);
  const ownStorageKey = storageKey(document.id);
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  const sync = () => store.sync(document);
  const current = () => store.entries.get(document.id)!;
  let name: string | null = null;
  let namePending = false;

  function readName(): void {
    if (namePending || !storage) return;
    try {
      const value = storage.getItem(nameKey);
      name = value === null ? null : string(value, 'name', 80, true);
    } catch {
      // Keep the last valid in-memory name when storage is unavailable.
    }
  }

  function saveName(): void {
    if (!namePending || name === null || !storage) return;
    try { storage.setItem(nameKey, name); namePending = false; }
    catch { /* Try again on the next change. */ }
  }

  readName();
  let entry = sync();
  if (options.initial !== undefined) {
    const initial = readExchange(options.initial);
    entry = { ...entry, file: { ...mergeExchange(entry.file, initial), document } };
  }
  store.save(entry, true);

  storage?.onChange?.(key => {
    if (key === nameKey) readName();
    if (key === null || key === ownStorageKey) {
      let erased = false;
      try { erased = storage.getItem(ownStorageKey) === null; }
      catch { /* Keep the in-memory entry. */ }
      if (erased) store.erase(document, true);
      else store.save(sync(), true);
    }
    emit();
  });

  const mutations = localMutations(sync, () => { readName(); return name; }, (before, records, ids) => {
    const file = assemble(document, records);
    store.save({ ...before, file, uncopied: [...new Set([...before.uncopied, ...ids])] });
    saveName();
    emit();
  }, store.random, options.now ?? (() => new Date()));

  function other(id: string) {
    return store.entries.get(id) ?? store.read(id);
  }

  return {
    ...mutations,
    list: () => structuredClone((current().file.threads ?? []).flatMap(thread => {
      const messages = thread.messages?.filter(message => !('deleted' in message));
      return messages?.length ? [{ ...thread, messages }] : [];
    })),
    others: () => structuredClone(current().others.flatMap(id => other(id)?.file ?? [])),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    person: () => { readName(); return { name, key: current().key }; },
    setName(value) {
      name = string(value, 'name', 80, true);
      namePending = true;
      saveName();
      emit();
    },
    copied() {
      store.save({ ...sync(), uncopied: [] });
      emit();
    },
    erase() {
      store.erase(document, false);
      emit();
    },
    damagedFiles: () => store.damagedFiles(document.id),
    output(kind, view, documentId = document.id) {
      const file = documentId === document.id ? current().file
        : current().others.includes(documentId) ? other(documentId)?.file : undefined;
      if (!file) return fail('document', 'no-document');
      return structuredClone(kind === 'shareable' ? makeShareable(file, view) : file);
    },
    status: () => ({ persisted: store.persisted(document.id) && !namePending, uncopied: current().uncopied.length,
      damaged: store.damagedFiles(document.id).length }),
    plan(input, view) {
      const file = readExchange(input);
      const foreign = file.document.id !== document.id;
      const target = foreign ? store.sync(file.document, false) : sync();
      const plan = planImport(target.file, file, target.key, view);
      return { ...plan, otherDocument: foreign };
    },
    apply(plan, accept) {
      const foreign = plan.file.document.id !== document.id;
      const home = sync();
      const target = foreign ? store.sync(plan.file.document, false) : home;
      const file = applyImport(target.file, plan, target.key, accept);
      store.save({ ...target, file });
      if (foreign && !home.others.includes(file.document.id))
        store.save({ ...home, others: [...home.others, file.document.id] });
      emit();
    },
  };
}
