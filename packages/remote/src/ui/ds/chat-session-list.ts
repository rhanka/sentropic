import type { ChatSession, ChatSessionGroup, SessionListMethods, SessionListProperties } from './contract.ts';
import { drawn, make, mark, place } from './drawn.ts';
import type { Win } from './drawn.ts';

interface Row { readonly item: HTMLLIElement; readonly button: HTMLButtonElement; said?: string }
interface Group { readonly root: HTMLElement; readonly heading: HTMLElement; readonly list: HTMLElement; readonly omitted: HTMLElement }

const CLASS = 'st-chatSessionList';

/** `st-chat-session-list`: the sessions by groups. The page says which one is open. */
export function chatSessionList(win: Win) {
  return class extends drawn<SessionListProperties>(win) implements SessionListMethods {
    #nav: HTMLElement | undefined;
    #empty: HTMLElement | undefined;
    #rows = new Map<string, Row>();
    #groups = new Map<string, Group>();

    draw() {
      const doc = this.ownerDocument;
      const { label, groups, emptyLabel } = this.props;
      const nav = this.#nav ??= make(doc, 'nav', CLASS);
      const empty = this.#empty ??= make(doc, 'p', `${CLASS}__empty`);
      const before = this.#rows;
      const focused = [...before].find(([, { button }]) => button === doc.activeElement);
      this.#rows = new Map(groups.flatMap(({ sessions }) =>
        sessions.map((session) => [session.id, this.#row(session, before.get(session.id))] as const)));
      const parts = groups.map((group) => [group.id, this.#group(group, this.#groups.get(group.id))] as const);
      this.#groups = new Map(parts);
      nav.setAttribute('aria-label', label);
      empty.textContent = emptyLabel;
      place(nav, [...parts.map(([, { root }]) => root), ...(this.#rows.size || !emptyLabel ? [] : [empty])]);
      place(this, [nav]);
      // The focus follows its row to its new place. Without that row, the keyboard stays in the list.
      if (focused && doc.activeElement !== focused[1].button) this.focusSession(focused[0]);
    }

    focusSession(id?: string): boolean {
      const free = [...this.#rows].filter(([, { button }]) => !button.hasAttribute('aria-disabled'));
      const [, row] = free.find(([key]) => key === id) ?? free.find(([key]) => key === this.props.activeId) ?? free[0] ?? [];
      row?.button.focus();
      return row !== undefined;
    }

    #group({ id, label, sessions, omittedCount }: ChatSessionGroup, known?: Group): Group {
      const doc = this.ownerDocument;
      const group = known ?? {
        root: make(doc, 'div', `${CLASS}__group`), heading: make(doc, 'h3', `${CLASS}__groupHeading`),
        list: make(doc, 'ul', `${CLASS}__list`), omitted: make(doc, 'p', `${CLASS}__omitted`),
      };
      const { root, heading, list, omitted } = group;
      heading.textContent = label;
      heading.id = `sessions-${id}`;
      mark(list, 'aria-labelledby', label && heading.id);
      omitted.textContent = omittedCount ? this.props.labels.omitted(omittedCount) : '';
      place(list, sessions.map((session) => this.#rows.get(session.id)!.item));
      place(root, [...(label ? [heading] : []), list, ...(omittedCount ? [omitted] : [])]);
      return group;
    }

    #row(session: ChatSession, known?: Row): Row {
      const doc = this.ownerDocument;
      const { id, title, disabled } = session;
      const row = known ?? { item: make(doc, 'li'), button: make(doc, 'button', `${CLASS}__item`) };
      const { item, button } = row;
      if (!known) {
        button.type = 'button';
        button.dataset.sessionId = id;
        button.addEventListener('click', () => { if (!button.hasAttribute('aria-disabled')) this.emit('st-session-select', { id }); });
        item.append(button);
      }
      const active = id === this.props.activeId;
      button.classList.toggle(`${CLASS}__item--active`, active);
      mark(button, 'aria-current', active && 'true');
      mark(button, 'aria-disabled', disabled && 'true');
      button.setAttribute('aria-label', title);
      this.#fill(row, session);
      return row;
    }

    /** The name of a session, then what is said of it, in the order in which a screen reader says it. */
    #fill(row: Row, { id, title, status = '', agent, detail, preview, unread, pendingCount }: ChatSession) {
      const doc = this.ownerDocument;
      const { statusLabels, statusTones, labels } = this.props;
      // A workstation can send a word that this page does not know: it is shown, without a colour.
      const tone = statusTones[status] ?? 'neutral';
      const about = {
        state: statusLabels[status] ?? status, agent, detail, preview,
        unread: unread && labels.unread, pending: pendingCount && labels.pending(pendingCount),
      };
      const said = JSON.stringify([title, tone, about]);
      if (said === row.said) return;
      row.said = said;
      const part = (name: keyof typeof about, className = `${CLASS}__${name}`) => {
        const text = about[name];
        return text ? [Object.assign(make(doc, 'span', className, text), { id: `session-${id}-${name}` })] : [];
      };
      const state = part('state', 'st-statusDot');
      const dot = make(doc, 'span', `st-statusDot__dot st-statusDot__dot--${tone}`);
      dot.classList.toggle('st-statusDot__dot--pulse', status === 'working');
      state[0]?.prepend(dot);
      const meta = make(doc, 'span', `${CLASS}__meta`);
      meta.append(...state, ...part('agent'), ...part('detail'));
      row.button.replaceChildren(make(doc, 'span', `${CLASS}__title`, title), meta,
        ...part('preview'), ...part('unread'), ...part('pending', `st-badge ${CLASS}__pending`));
      mark(row.button, 'aria-describedby', [...row.button.querySelectorAll('[id]')].map((node) => node.id).join(' '));
    }
  };
}
