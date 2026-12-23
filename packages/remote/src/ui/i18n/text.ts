import { messages } from './messages.ts';
import type { MessageKey } from './messages.ts';

export type Locale = 'en' | 'fr';
export type Values = Readonly<Record<string, string | number>>;
type Keys = MessageKey | readonly MessageKey[];

const STORED_LOCALE = 'locale';
const isLocale = (value: unknown): value is Locale => value === 'en' || value === 'fr';

/** The language chosen by hand on this browser, else the first of ours it asks for, else French. */
export function preferredLocale(win: Window): Locale {
  let stored: string | null = null;
  try { stored = win.localStorage.getItem(STORED_LOCALE); } catch { /* storage refused: follow the browser */ }
  if (isLocale(stored)) return stored;
  return win.navigator.languages.map((tag) => tag.slice(0, 2).toLowerCase()).find(isLocale) ?? 'fr';
}

export function rememberLocale(win: Window | null, locale: Locale): void {
  try { win?.localStorage.setItem(STORED_LOCALE, locale); } catch { /* storage refused: this page only */ }
}

export const localeOf = (doc: Document): Locale => doc.documentElement.lang.startsWith('fr') ? 'fr' : 'en';

export function t(doc: Document, keys: Keys, values: Values = {}): string {
  return [keys].flat().map((key) => (messages[key as MessageKey][localeOf(doc)] as string)
    .replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]))).join(' ');
}

const bound = new WeakMap<Element, Map<string, { keys: Keys; values?: Values; shown: string }>>();
const TEXT = 'text';

function bind(node: Element, name: string, keys: Keys, values?: Values): void {
  const shown = t(node.ownerDocument, keys, values);
  // The same text written again would be announced again.
  if (name === TEXT) { if (node.textContent !== shown) node.textContent = shown; }
  else node.setAttribute(name, shown);
  const entries = bound.get(node) ?? new Map();
  bound.set(node, entries.set(name, { keys, values, shown }));
}

/** Writes messages as the text of a node and keeps them in the page's language. */
export function setText(node: Element, keys: Keys, values?: Values): void {
  bind(node, TEXT, keys, values);
}

/** The same for an attribute: an accessible name, a placeholder. */
export function setLabel(node: Element, key: MessageKey, name = 'aria-label'): void {
  bind(node, name, key);
}

/** Whether a node still shows this message, alone or first: compare keys, never texts. */
export function shows(node: Element, key: MessageKey): boolean {
  const entry = bound.get(node)?.get(TEXT);
  return [entry?.keys].flat()[0] === key && entry?.shown === node.textContent;
}

/** After a language change. A text written since by other means is left alone. */
export function localizeTexts(root: Element): void {
  for (const node of [root, ...root.querySelectorAll('*')]) {
    for (const [name, { keys, values, shown }] of bound.get(node) ?? []) {
      if ((name === TEXT ? node.textContent : node.getAttribute(name)) === shown) bind(node, name, keys, values);
    }
  }
}
