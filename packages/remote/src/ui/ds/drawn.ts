// What the elements of `contract.ts` share while they are drawn here. TEMPORARY: this file,
// `chat-session-list.ts`, `chat-message.ts`, `chat-thread.ts`, `elements.ts` and the last part of `../chat/code.css`
// leave once `@sentropic/design-system-elements/chat-code` gives what the contract asks for.
import type { ChatText } from './contract.ts';

export type Win = Window & typeof globalThis;

function clearLogFocus(this: HTMLElement): void {
  this.removeEventListener('blur', onLogBlur);
  this.removeEventListener('keydown', clearLogFocus, true);
  this.removeAttribute('data-programmatic-focus');
}

function onLogBlur(this: HTMLElement): void {
  if (this.ownerDocument.activeElement !== this) clearLogFocus.call(this);
}

/** Keep the log in keyboard reach when the page moves focus to it. */
export function focusLog(log: HTMLElement): void {
  const doc = log.ownerDocument;
  if (doc.activeElement === log) return;
  log.setAttribute('data-programmatic-focus', '');
  log.addEventListener('blur', onLogBlur);
  log.addEventListener('keydown', clearLogFocus, true);
  log.focus({ preventScroll: true });
  if (doc.activeElement !== log) clearLogFocus.call(log);
}

/** A node with its class and its text. Never markup: the texts of a session come from outside. */
export function make<Tag extends keyof HTMLElementTagNameMap>(doc: Document, tag: Tag, className = '', text = ''): HTMLElementTagNameMap[Tag] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** These children, in this order. One that stays where it is keeps its focus, its scroll and its tap. */
export function place(parent: Node, children: readonly Node[]): void {
  const kept = new Set(children);
  for (const child of [...parent.childNodes]) if (!kept.has(child as Node)) child.remove();
  let now = parent.firstChild;
  for (const child of children) if (child === now) now = now.nextSibling; else parent.insertBefore(child, now);
}

/** Writes a text that grows by its end, or by its beginning: what a person selected in it stays. */
export function write(node: HTMLElement, text: string): void {
  const before = node.textContent ?? '';
  const marked = node.firstElementChild !== null;
  if (text === before && !marked) return;
  const only = node.childNodes.length === 1 && before !== '' && !marked ? node.firstChild as Text : undefined;
  if (only && text.startsWith(before)) only.appendData(text.slice(before.length));
  else if (only && text.endsWith(before)) only.insertData(0, text.slice(0, -before.length));
  else node.textContent = text;
}

/** What a screen reader says of a text. */
export const aloud = (text: ChatText) => typeof text === 'string' ? text : text.map(({ text, name }) => name ?? text).join('');

/** Writes a text that can be in pieces, with a mark for each one that has a name. What is there already stays. */
export function spell(node: HTMLElement, text: ChatText): void {
  if (typeof text === 'string') { write(node, text); return; }
  const doc = node.ownerDocument;
  const pieces = text.map(({ text, name }) => {
    if (!name) return doc.createTextNode(text);
    const sign = make(doc, 'span', 'st-chatSign', text);
    sign.setAttribute('role', 'img');
    sign.setAttribute('aria-label', name);
    return sign;
  });
  if (pieces.length !== node.childNodes.length || pieces.some((piece, at) => !piece.isEqualNode(node.childNodes[at]))) node.replaceChildren(...pieces);
}

/** An attribute that is there only when it says something. */
export function mark(node: Element, name: string, value: string | false | undefined): void {
  if (value) node.setAttribute(name, value); else node.removeAttribute(name);
}

/** An element drawn in the page from its properties, in one go for each `assign`. */
export function drawn<Properties extends object>(win: Win) {
  abstract class Drawn extends win.HTMLElement {
    props = {} as Properties;
    #ready = false;
    abstract draw(): void;
    connectedCallback() { if (this.#ready) this.draw(); }
    assign(values: Partial<Properties>) {
      Object.assign(this.props, values);
      this.#ready = true;
      if (this.isConnected) this.draw();
    }
    emit(type: string, detail?: object) {
      this.dispatchEvent(new win.CustomEvent(type, { detail, bubbles: true, composed: true }));
    }
  }
  return Drawn;
}
