import { chatSessionList } from './chat-session-list.ts';
import { chatThread } from './chat-thread.ts';
import type { Win } from './drawn.ts';

const ELEMENTS = { 'st-chat-session-list': chatSessionList, 'st-chat-thread': chatThread };

/**
 * Registers the elements that this page calls: without them a session cannot open. One that is already
 * there stays, so that the design system can bring its own under the same tag.
 */
export function defineElements(win: Win): void {
  for (const [tag, element] of Object.entries(ELEMENTS)) {
    if (!win.customElements.get(tag)) win.customElements.define(tag, element(win));
  }
}
