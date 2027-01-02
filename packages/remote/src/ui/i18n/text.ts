import { messages } from './messages.ts';
import type { MessageKey } from './messages.ts';

export type Locale = 'en' | 'fr';
export type Values = Readonly<Record<string, string | number>>;
type Keys = MessageKey | readonly MessageKey[];

const STORED_LOCALE = 'sentropic.remote.locale';
const isLocale = (value: unknown): value is Locale => value === 'en' || value === 'fr';

/** The language chosen by hand on this browser, if any. A detected language is never one. */
export function chosenLocale(win: Window | null): Locale | undefined {
  let stored: string | null | undefined;
  try { stored = win?.localStorage.getItem(STORED_LOCALE); } catch { /* storage refused: follow the browser */ }
  return isLocale(stored) ? stored : undefined;
}

/** That language, else the first one of the browser whose base tag is exactly ours, else French. */
export function preferredLocale(win: Window): Locale {
  return chosenLocale(win) ?? win.navigator.languages.map((tag) => tag.split('-')[0].toLowerCase()).find(isLocale) ?? 'fr';
}

/** Without a language, the page follows the browser again. */
export function rememberLocale(win: Window | null, locale?: Locale): void {
  try {
    if (locale) win?.localStorage.setItem(STORED_LOCALE, locale);
    else win?.localStorage.removeItem(STORED_LOCALE);
  } catch { /* storage refused: this page only */ }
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
  else if (node.getAttribute(name) !== shown) node.setAttribute(name, shown);
  const entries = bound.get(node) ?? new Map();
  bound.set(node, entries.set(name, { keys, values, shown }));
}

/** Writes messages as the text of a node and keeps them in the page's language. */
export function setText(node: Element, keys: Keys, values?: Values): void {
  bind(node, TEXT, keys, values);
}

/** The same for an attribute: an accessible name, a placeholder. */
export function setLabel(node: Element, key: MessageKey, name = 'aria-label', values?: Values): void {
  bind(node, name, key, values);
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

const shortLabels: Partial<Record<MessageKey, MessageKey>> = {
  'phone.browser.action': 'phone.browser.short',
  'phone.uncertainKey.action': 'phone.uncertainKey.short',
  'stop.remote': 'stop.short',
  'recover.reactivate': 'recover.reactivate.short',
  'recover.unquarantine': 'recover.unquarantine.short',
  'control.take': 'control.take.short',
  'control.release': 'control.release.short',
  'empty.dismissText': 'empty.dismissText.short',
  'terminal.close': 'terminal.close.short',
};

export function setActionText(button: HTMLButtonElement, label: MessageKey): HTMLButtonElement {
  setText(button, shortLabels[label] ?? label);
  setLabel(button, label);
  return button;
}
