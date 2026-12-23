import { messages } from './messages.ts';
import type { MessageKey } from './messages.ts';

const bound = new WeakMap<Element, Map<string, { key: MessageKey; shown: string }>>();

const read = (node: Element, name: string) => name === 'text' ? node.textContent : node.getAttribute(name);

/** Writes a message on a node, as its text or as an attribute, and keeps it in the page's language. */
export function setText(node: Element, key: MessageKey, name = 'text'): void {
  const shown = messages[key][node.ownerDocument.documentElement.lang === 'fr' ? 'fr' : 'en'];
  if (name === 'text') node.textContent = shown;
  else node.setAttribute(name, shown);
  const entries = bound.get(node) ?? new Map();
  bound.set(node, entries.set(name, { key, shown }));
}

/** After a language change. A text written since by other means is left alone. */
export function localizeTexts(root: Element): void {
  for (const node of [root, ...root.querySelectorAll('*')]) {
    for (const [name, { key, shown }] of bound.get(node) ?? []) if (read(node, name) === shown) setText(node, key, name);
  }
}
