// What the elements of `contract.ts` share while they are drawn here. TEMPORARY: this file,
// `chat-session-list.ts`, `chat-message.ts`, `chat-thread.ts`, `elements.ts` and the last part of `../chat/code.css`
// leave once `@sentropic/design-system-elements/chat-code` gives what the contract asks for.

export type Win = Window & typeof globalThis;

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
  children.forEach((child, index) => {
    const now = parent.childNodes[index] ?? null;
    if (now !== child) parent.insertBefore(child, now);
  });
}

/** Writes a text that grows by its end, or by its beginning: what a person selected in it stays. */
export function write(node: HTMLElement, text: string): void {
  const before = node.textContent ?? '';
  if (text === before) return;
  const only = node.childNodes.length === 1 && before !== '' ? node.firstChild as Text : undefined;
  if (only && text.startsWith(before)) only.appendData(text.slice(before.length));
  else if (only && text.endsWith(before)) only.insertData(0, text.slice(0, -before.length));
  else node.textContent = text;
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
