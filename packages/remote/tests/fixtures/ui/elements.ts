import type { Window } from 'happy-dom';

/**
 * Stand-ins for the elements of the design system, by the contract of `src/ui/ds/contract.ts`. They
 * draw in the light DOM, so that a test reads the page with one query. They have no word of their
 * own: what the page forgets to say is missing here too, and a property out of the contract throws.
 */
export function defineElements(window: Window): void {
  const { document, customElements, CustomEvent, HTMLElement } = window as any;
  const make = (tag: string, data: Record<string, unknown> = {}, ...children: unknown[]) => {
    const node = Object.assign(document.createElement(tag), data);
    node.append(...children.filter((child) => child !== undefined && child !== false && child !== ''));
    return node;
  };

  abstract class Drawn extends HTMLElement {
    static known: readonly string[] = [];
    props: Record<string, any> = {};
    connectedCallback() { this.draw(); }
    assign(values: Record<string, unknown>) {
      const unknown = Object.keys(values).filter((key) => !(this.constructor as typeof Drawn).known.includes(key));
      if (unknown.length) throw new TypeError('Out of the contract: ' + unknown.join());
      Object.assign(this.props, values);
      if (this.isConnected) this.draw();
    }
    emit(type: string, detail?: object) { this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true })); }
    abstract draw(): void;
  }

  class SessionList extends Drawn {
    static override known = ['label', 'groups', 'activeId', 'controlled', 'statusLabels', 'statusTones', 'locale', 'emptyLabel', 'labels'];
    rows = new Map<string, HTMLButtonElement>();
    row(session: any) {
      const { statusLabels, labels, activeId } = this.props;
      const row = this.rows.get(session.id) ?? make('button', { type: 'button', onclick: () => {
        if (row.getAttribute('aria-disabled') !== 'true') this.emit('st-session-select', { id: session.id });
      } });
      row.dataset.sessionId = session.id;
      // A test finds a row by the one name of its session.
      row.setAttribute('aria-label', session.title);
      row[session.id === activeId ? 'setAttribute' : 'removeAttribute']('aria-current', 'true');
      row[session.disabled ? 'setAttribute' : 'removeAttribute']('aria-disabled', 'true');
      row.replaceChildren(...[
        session.title, session.status && (statusLabels[session.status] ?? session.status), session.agent, session.detail, session.preview,
        session.unread && labels.unread, session.pendingCount && labels.pending(session.pendingCount),
      ].filter(Boolean).map((text) => make('span', { textContent: text })));
      return row;
    }
    draw() {
      const { label, groups = [], emptyLabel } = this.props;
      const focused = this.contains(document.activeElement) && document.activeElement.dataset.sessionId;
      const shown = new Map(groups.flatMap((group: any) => group.sessions.map((session: any) => [session.id, this.row(session)])));
      this.rows = shown as Map<string, HTMLButtonElement>;
      const nav = make('nav', {}, ...groups.map((group: any) => make('div', {},
        group.label && make('h3', { textContent: group.label }),
        make('ul', {}, ...group.sessions.map(({ id }: any) => make('li', {}, shown.get(id)))),
        group.omittedCount && make('p', { textContent: this.props.labels.omitted(group.omittedCount) }))),
      !shown.size && make('p', { textContent: emptyLabel }));
      nav.setAttribute('aria-label', label);
      this.replaceChildren(nav);
      if (focused) this.rows.get(focused)?.focus();
    }
    focusSession(id?: string) {
      const free = [...this.rows.values()].filter((row) => row.getAttribute('aria-disabled') !== 'true');
      const row = free.find((item) => item.dataset.sessionId === id) ?? free.find((item) => item.hasAttribute('aria-current')) ?? free[0];
      row?.focus();
      return Boolean(row);
    }
  }

  customElements.define('st-chat-session-list', SessionList);
}
