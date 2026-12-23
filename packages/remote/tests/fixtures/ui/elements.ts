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

  class Thread extends Drawn {
    static override known = ['label', 'messages', 'labels', 'hasOlder', 'loadingOlder'];
    // There is no layout here: a test says where the person reads.
    atBottom = true;
    anchor: object | null = null;
    restored: object[] = [];
    nodes = new Map<string, any>();
    node(id: string, tag: string) {
      if (!this.nodes.has(id)) this.nodes.set(id, make(tag, { id }));
      return this.nodes.get(id);
    }
    block(block: any) {
      const node = this.node(block.id, 'div');
      node.className = block.type;
      const line = (textContent: string | undefined, tag = 'p') => textContent && make(tag, { textContent });
      const { labels = {} } = block;
      if (block.type === 'text') return [node, line(block.text), line(block.notice)];
      if (block.type === 'permission') return [node, ...[
        labels.title, labels.tool + ' ' + block.toolName, labels.target + ' ' + block.target, block.detail, block.scope,
        ...(block.value ? [labels.decision + ' ' + block.value] : [block.fallbackReason, labels.fallbackAction]),
      ].map((text) => line(text))];
      const toggle = node.querySelector('button') ?? make('button', { type: 'button' });
      toggle.onclick = () => this.emit('st-tool-toggle', { toolCallId: block.toolCallId, expanded: !block.expanded });
      toggle.textContent = [block.toolName, block.summary, block.statusLabels[block.status]].filter(Boolean).join(' · ');
      toggle.setAttribute('aria-expanded', String(block.expanded));
      return [node, toggle, ...(block.expanded ? [line(block.args, 'pre'), line(block.result, 'pre')] : []), line(block.truncated && labels.truncated)];
    }
    message(message: any) {
      const node = this.node(message.id, 'article');
      node.dataset.role = message.role;
      node.setAttribute('aria-label', message.authorLabel);
      node.setAttribute('aria-busy', String(message.status === 'processing'));
      const parts = message.blocks.map((block: any) => {
        const [part, ...lines] = this.block(block);
        part.replaceChildren(...lines.filter(Boolean));
        return part;
      });
      node.replaceChildren(...[message.notice, ...parts, message.outcome].filter(Boolean)
        .map((part) => typeof part === 'string' ? make('p', { textContent: part }) : part));
      return node;
    }
    draw() {
      const { label, messages = [], labels = {}, hasOlder, loadingOlder } = this.props;
      const focused = this.contains(document.activeElement) && document.activeElement;
      const log = this.node('log', 'div');
      log.setAttribute('role', 'log');
      log.setAttribute('aria-label', label);
      log.tabIndex = 0;
      log.replaceChildren(...[
        hasOlder && make('button', { type: 'button', disabled: loadingOlder, textContent: loadingOlder ? labels.loadingOlder : labels.older, onclick: () => this.emit('st-thread-older') }),
        ...messages.map((message: any) => this.message(message)),
        !this.atBottom && make('button', { type: 'button', textContent: labels.latest, onclick: () => this.scrollToLatest() }),
      ].filter(Boolean));
      if (!log.isConnected) this.append(log);
      if (focused) focused.focus();
    }
    captureAnchor() { return this.anchor; }
    restoreAnchor(anchor: any) {
      this.restored.push(anchor);
      return this.props.messages.some(({ id }: any) => id === anchor.messageId);
    }
    scrollToLatest(options?: { focus?: boolean }) {
      this.atBottom = true;
      this.draw();
      if (options?.focus) this.node('log', 'div').focus();
    }
  }

  customElements.define('st-chat-session-list', SessionList);
  customElements.define('st-chat-thread', Thread);
}
