import type { SessionEvent } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { followRefusal } from './follow-errors.js';

export function followSubscriptions() {
  const listeners = new Map<string, (event: SessionEvent) => void>();
  return {
    notify: (id: string, event: SessionEvent) => listeners.get(id)?.(event),
    async *subscribe(id: string, signal: AbortSignal, start: () => Promise<void>) {
      if (listeners.has(id)) { yield followRefusal('busy'); return; }
      const events: SessionEvent[] = [];
      let wake: (() => void) | undefined;
      const abort = () => wake?.();
      listeners.set(id, event => {
        if (event.type === 'content_replace' && events.at(-1)?.type === 'content_replace') events.pop();
        events.push(event);
        wake?.();
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        await start();
        while (!signal.aborted) {
          const next = events.shift();
          if (!next) { await new Promise<void>(resolve => { wake = resolve; }); continue; }
          yield next;
          if (next.type === 'done' || next.type === 'refused') return;
        }
      } catch (error) { yield followRefusal(error); }
      finally {
        signal.removeEventListener('abort', abort);
        listeners.delete(id);
      }
    },
  };
}
