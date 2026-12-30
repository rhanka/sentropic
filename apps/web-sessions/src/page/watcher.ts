import type { Refusal, SessionEvent } from '../../../../packages/llm-mesh/src/sessions/index.js';
import { answerState, type StopMarker } from './finish.js';
import { isVisible } from './markdown.js';
import { readTurns, type TurnMarkers } from './reader.js';

export function watchSession(options: {
  document: Document;
  markers: TurnMarkers & { stop?: string };
  cursor: string;
  quietMs: number;
  requireFinal?: boolean;
  bound: () => boolean;
  check?: () => Refusal | undefined;
  signal: AbortSignal;
  emit: (event: SessionEvent) => void;
  now?: () => number;
}) {
  const { document, markers, cursor, quietMs, bound, signal, emit, now = Date.now } = options;
  const startedAt = now();
  let changedAt = startedAt;
  let seenStop = false;
  let previousStop: StopMarker = 'unknown';
  let text = '';
  let answerKey: string | undefined;
  let closed = false;

  const observer = new MutationObserver(refresh);
  const timer = setInterval(refresh, 2_000);
  function close() {
    closed = true;
    observer.disconnect();
    clearInterval(timer);
    signal.removeEventListener('abort', abort);
  }
  function refuse(reason: Refusal) {
    close();
    emit({ type: 'refused', data: { reason } });
  }
  function abort() { refuse('stopped'); }

  function refresh() {
    if (closed) return;
    if (signal.aborted) return abort();
    try {
      if (!bound()) return refuse('wrong_session');
      const reason = options.check?.();
      if (reason) return refuse(reason);
      sample();
    } catch { refuse('site_changed'); }
  }

  function sample() {
    const turns = readTurns(document, markers);
    const anchor = turns.findIndex((turn) => turn.role === 'user' && turn.key === cursor);
    if (anchor < 0) return refuse('site_changed');
    const replies = turns.slice(anchor + 1);
    if (replies.some((turn) => turn.role === 'user')) return refuse('wrong_session');
    if (replies.length > 1) return refuse('ambiguous');
    const answer = replies[0];
    if (answerKey && answerKey !== answer?.key) return refuse('site_changed');

    const controls = markers.stop ? Array.from(document.querySelectorAll(markers.stop)).filter(isVisible) : [];
    if (controls.length > 1) return refuse('ambiguous');
    seenStop ||= controls.length === 1;
    const final = answer?.state === 'complete';
    const stop = controls.length || (options.requireFinal && !final) ? 'running' : seenStop || final ? 'gone' : 'unknown';
    const time = now();
    if (stop !== previousStop) changedAt = time;
    previousStop = stop;

    if (answer && answer.text !== text) {
      const next = answer.text;
      const event = next.startsWith(text)
        ? { type: 'content_delta', data: { delta: next.slice(text.length) } } as const
        : { type: 'content_replace', data: { turnKey: answer.key, text: next } } as const;
      text = next;
      answerKey = answer.key;
      changedAt = time;
      emit(event);
    }
    const state = answerState({ text, stop, startedAt, changedAt, now: time, quietMs });
    if (state !== 'running' && !closed) {
      close();
      emit({ type: 'done', data: { metadata: { state, turnKey: answer?.key } } });
    }
  }

  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  signal.addEventListener('abort', abort, { once: true });
  refresh();
  return { refresh, close };
}
