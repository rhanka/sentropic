import { choiceFits, compactWords } from './answers.js';
import type { DocumentView, ExchangeFile, ExchangeMessage, ExchangePlace, ExchangeThread, LocatedPlace, Passage } from './types.js';
import { fail } from './validation.js';
import { writeExchange } from './yaml-writer.js';

function inspect(place: ExchangePlace, view: DocumentView): { result: LocatedPlace; passages: Passage[] } {
  const passages: Passage[] = [];
  if (place.kind === 'document') return { result: { outcome: 'exact' }, passages };
  const ids = [place.block, ...(place.also ?? [])];
  let missing = false;
  let removed = false;
  for (const [index, id] of ids.entries()) {
    const passage = id ? view.passage(id, index === 0 ? place.row : undefined,
      index === 0 ? place.column : undefined) : null;
    if (passage?.removed) removed = true;
    if (!passage || passage.removed) {
      missing = true;
      continue;
    }
    passages.push(passage);
  }
  if (!passages.length) {
    return { result: { outcome: 'unresolved', missing: 'block', ...(removed ? { removed: true } : {}) }, passages };
  }
  const absent = passages.find(passage => passage.missing)?.missing;
  if (missing || absent) return { result: { outcome: 'source-changed', missing: absent ?? 'block' }, passages };
  const first = passages[0];
  const quote = compactWords(place.quote ?? '');
  const words = compactWords(place.kind === 'block' ? first.words : passages.map(passage => passage.words).join(''));
  const matches = !quote ? !words : place.kind === 'text' ? words.includes(quote)
    : first.part === 'question' ? words === quote : words.startsWith(quote);
  return { result: matches ? { outcome: 'exact' } : { outcome: 'source-changed', missing: 'words' }, passages };
}

export function locatePlace(place: ExchangePlace, view: DocumentView | null): LocatedPlace {
  return view ? inspect(place, view).result : { outcome: 'unavailable' };
}

export function fitsThread(thread: ExchangeThread, view: DocumentView): boolean {
  const { result, passages } = inspect(thread.place, view);
  return result.outcome === 'exact' && (thread.messages ?? []).every(message =>
    'deleted' in message || !message.choice || choiceFits(passages[0], message.choice));
}

export function makeShareable(file: ExchangeFile, view: DocumentView | null): ExchangeFile {
  if (!view || view.id !== file.document.id) fail('document', 'no-document');
  if (!view.version) fail('document.version', 'no-version');
  let removed = file.removed ?? 0;
  const threads: ExchangeThread[] = [];
  for (const thread of file.threads ?? []) {
    const { result, passages } = inspect(thread.place, view);
    const readable = passages.every(passage => passage.part === 'body'
      ? passage.mark !== 'internal' : (passage.mark ?? view.mark) === 'open');
    const live = thread.messages?.filter((message): message is ExchangeMessage => !('deleted' in message)) ?? [];
    const choicesFit = live.every(message => !message.choice || choiceFits(passages[0], message.choice));
    if (result.outcome === 'exact' && readable && choicesFit) {
      const place = thread.place.kind !== 'document'
        ? { ...thread.place, label: passages[0].label } : thread.place;
      threads.push({ ...thread, place });
    } else if (live.length) removed++;
  }
  const result: ExchangeFile = {
    format: file.format, output: 'shareable', removed,
    document: { id: view.id, title: view.title, version: view.version },
    ...(threads.length ? { threads } : {}),
  };
  writeExchange(result);
  return result;
}
