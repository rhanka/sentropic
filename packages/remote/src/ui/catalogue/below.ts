import type { PaneItem } from '@sentropic/chat-ui/pane';
import { messages } from '../i18n/messages.ts';
import type { Locale } from '../i18n/text.ts';

const WORDS = {
  awaiting: ['sessions.asksOne', 'sessions.asksMany'],
  blocking: ['sessions.heldOne', 'sessions.heldMany'],
} as const;

const count = (nodes: readonly PaneItem[], own: PaneItem['own']): number =>
  nodes.reduce((sum, node) => sum + Number(node.own === own) + Number(node.lead?.own === own) + count(node.children, own), 0);

/** What a folded line says aloud after its name: its sign alone does not reach a person who listens. */
export function saidBelow(name: string, children: readonly PaneItem[], signal: PaneItem['decision'], locale: Locale): string {
  if (signal !== 'awaiting' && signal !== 'blocking') return name;
  const sessions = count(children, signal);
  return name + ', ' + messages[WORDS[signal][sessions === 1 ? 0 : 1]][locale].replace('{count}', String(sessions));
}

/** Gives their spoken names to the lines of the groups. The open ones keep their name alone. `nodes`: the whole tree, as for the
 * signs. A search hides some lines, and takes nothing from the count. */
export function nameGroups(root: Element, nodes: readonly PaneItem[], open: readonly string[], locale: Locale): void {
  const lines = new Map([...root.querySelectorAll<HTMLElement>('[data-row]')].map(line => [line.dataset.row, line]));
  (function walk(list: readonly PaneItem[]) {
    for (const node of list) {
      if (node.kind !== 'agent' && !node.lead) {
        const said = saidBelow(node.label, node.children, open.includes(node.key) ? null : node.decision, locale);
        const line = lines.get(node.key)?.querySelector(':scope > .groupLine > .group');
        if (line && line.getAttribute('aria-label') !== said) line.setAttribute('aria-label', said);
      }
      walk(node.children);
    }
  })(nodes);
}
