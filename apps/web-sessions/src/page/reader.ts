import type { SessionPage, SessionTurn } from '../../../../packages/llm-mesh/src/sessions/index.js';
import { isVisible, mdOf } from './markdown.js';

export interface TurnMarkers { user: string; assistant: string; final?: string }

export function readTurnEntries(document: Document, markers: TurnMarkers): { element: Element; turn: SessionTurn }[] {
  let question = 'unbound';
  let position = 0;
  let reply = 0;
  return Array.from(document.querySelectorAll(`${markers.user},${markers.assistant}`))
    .filter(isVisible).map((element) => {
      const user = element.matches(markers.user);
      if (user && element.matches(markers.assistant)) throw new Error('site_changed');
      if (element.parentElement?.closest(`${markers.user},${markers.assistant}`)) throw new Error('site_changed');
      const text = mdOf(element);
      const native = element.getAttribute('data-message-id') || element.id;
      if (user) {
        position++;
        question = native ? `user:id:${native}` : `user:text:${position}:${text}`;
        reply = 0;
        return { element, turn: { key: question, role: 'user', text, state: 'complete' } };
      }
      const final = markers.final && (element.matches(markers.final)
        || Array.from(element.querySelectorAll(markers.final)).some(isVisible));
      return { element, turn: {
        key: native ? `assistant:id:${native}` : `assistant:${++reply}:${question}`,
        role: 'assistant', text, state: final ? 'complete' : 'doubtful',
      } };
    });
}

export function readTurns(document: Document, markers: TurnMarkers): SessionTurn[] {
  return readTurnEntries(document, markers).map(({ turn }) => turn);
}

export function readPage(document: Document, markers: TurnMarkers, before?: string, historyComplete = false): SessionPage {
  let turns = readTurns(document, markers);
  if (before !== undefined) {
    const index = turns.findIndex((turn) => turn.key === before);
    if (index < 0 || turns.slice(index + 1).some((turn) => turn.key === before)) {
      return { turns: [], cursor: '', partial: true };
    }
    turns = turns.slice(0, index);
  }
  const cursor = [...turns].reverse().find((turn) => turn.role === 'user')?.key ?? '';
  return { turns, cursor, partial: !historyComplete };
}
