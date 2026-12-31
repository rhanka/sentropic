import type { Refusal, SessionEvent, SessionTurn } from '../../../../packages/llm-mesh/src/sessions/index.js';
import { answerState, type StopMarker } from './finish.js';
import { isVisible } from './markdown.js';
import { readTurnEntries, type TurnMarkers } from './reader.js';

export function watchSession(options: {
  document: Document;
  markers: TurnMarkers & { stop?: string };
  cursor: string;
  quietMs: number;
  requireFinal?: boolean;
  bound: () => boolean;
  check?: () => Refusal | undefined;
  signal: AbortSignal;
  emit: (event: SessionEvent, answer?: SessionTurn) => void;
  now?: () => number;
}) {
  const { document, markers, cursor, quietMs, bound, signal, emit, now = Date.now } = options;
  const startedAt = now();
  let changedAt = startedAt;
  let seenStop = false;
  let stopWasVisible = false;
  let previousStop: StopMarker = 'unknown';
  let text = '';
  let answerKey: string | undefined;
  let answerElement: Element | undefined;
  let closed = false;
  let sealed = false;

  const observation = { childList: true, subtree: true, attributes: true, characterData: true };
  const observer = new MutationObserver(records => {
    if (closed) withdraw(records);
    else refresh(records);
  });
  const timer = setInterval(refresh, 2_000);
  function close() {
    closed = true;
    sealed = false;
    observer.disconnect();
    clearInterval(timer);
    signal.removeEventListener('abort', abort);
  }
  function refuse(reason: Refusal) {
    close();
    emit({ type: 'refused', data: { reason } });
  }
  function abort() { refuse('stopped'); }

  function stopControls() {
    return markers.stop ? Array.from(document.querySelectorAll(markers.stop)).filter(isVisible) : [];
  }

  function answerChanged(records: readonly MutationRecord[]) {
    const element = answerElement;
    return !!element && records.some(({ target, removedNodes }) =>
      element.contains(target) || Array.from(removedNodes).some(node => node.contains(element)));
  }

  function withdraw(records: readonly MutationRecord[]) {
    if (sealed && (answerChanged(records) || stopControls().length)) close();
  }

  function refresh(records: readonly MutationRecord[] = []) {
    if (closed) return;
    if (signal.aborted) return abort();
    try {
      if (!bound()) return refuse('wrong_session');
      const reason = options.check?.();
      if (reason) return refuse(reason);
      sample([...records, ...observer.takeRecords()]);
    } catch { refuse('site_changed'); }
  }

  function sample(records: readonly MutationRecord[]) {
    const entries = readTurnEntries(document, markers);
    const anchor = entries.findIndex(({ turn }) => turn.role === 'user' && turn.key === cursor);
    if (anchor < 0) return refuse('site_changed');
    const replies = entries.slice(anchor + 1);
    if (replies.some(({ turn }) => turn.role === 'user')) return refuse('wrong_session');
    if (replies.length > 1) return refuse('ambiguous');
    const { turn: answer, element } = replies[0] ?? {};
    if (answerKey && answerKey !== answer?.key) return refuse('site_changed');

    const controls = stopControls();
    if (controls.length > 1) return refuse('ambiguous');
    const stopVisible = controls.length === 1;
    seenStop ||= stopVisible;
    const final = answer?.state === 'complete';
    const stop = stopVisible || (options.requireFinal && !final) ? 'running' : seenStop || final ? 'gone' : 'unknown';
    const time = now();
    if (stopVisible !== stopWasVisible || stop !== previousStop || element !== answerElement || answerChanged(records)) changedAt = time;
    stopWasVisible = stopVisible;
    previousStop = stop;
    answerElement = element;

    if (answer && answer.text !== text) {
      const next = answer.text;
      const event = next.startsWith(text)
        ? { type: 'content_delta', data: { delta: next.slice(text.length) } } as const
        : { type: 'content_replace', data: { turnKey: answer.key, text: next } } as const;
      text = next;
      answerKey = answer.key;
      changedAt = time;
      emit(event, answer);
    }
    const state = answerState({ text, stop, startedAt, changedAt, now: time, quietMs });
    if (state !== 'running' && !closed) {
      close();
      if (state === 'complete' && element) {
        sealed = true;
        observer.observe(document, observation);
      }
      emit({ type: 'done', data: { metadata: { state, turnKey: answer?.key, observedRunning: seenStop } } }, answer);
    }
  }

  function unchanged() {
    withdraw(observer.takeRecords());
    if (!sealed || signal.aborted || !bound() || options.check?.()) return false;
    const entries = readTurnEntries(document, markers);
    const tail = entries.at(-1);
    return tail?.element === answerElement && tail?.turn.key === answerKey && tail?.turn.text === text
      && entries.at(-2)?.turn.key === cursor;
  }

  observer.observe(document, observation);
  signal.addEventListener('abort', abort, { once: true });
  refresh();
  return { refresh, close, unchanged };
}
