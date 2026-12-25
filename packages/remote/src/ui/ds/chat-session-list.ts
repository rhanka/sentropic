import type { ChatSession, ChatSessionGroup, SessionListMethods, SessionListProperties, Shape, Tone } from './contract.ts';
import { drawn, make, mark, place } from './drawn.ts';
import type { Win } from './drawn.ts';
import { icon } from './icons.ts';

interface Row { readonly item: HTMLLIElement; readonly button: HTMLButtonElement }
interface Group { readonly root: HTMLElement; readonly heading: HTMLElement; readonly list: HTMLElement; readonly omitted: HTMLElement }

const CLASS = 'st-chatSessionList';

/** `st-chat-session-list`: the sessions by groups. The page says which one is open. */
export function chatSessionList(win: Win) {
  return class extends drawn<SessionListProperties>(win) implements SessionListMethods {
    #nav: HTMLElement | undefined;
    #empty: HTMLElement | undefined;
    #legend: HTMLElement | undefined;
    #rows = new Map<string, Row>();
    #groups = new Map<string, Group>();

    draw() {
      const doc = this.ownerDocument;
      const { label, groups, emptyLabel, legend } = this.props;
      const nav = this.#nav ??= make(doc, 'nav', CLASS);
      const empty = this.#empty ??= make(doc, 'p', `${CLASS}__empty`);
      const foot = this.#legend ??= make(doc, 'p', `${CLASS}__legend`);
      const before = this.#rows;
      const focused = [...before].find(([, { button }]) => button === doc.activeElement);
      this.#rows = new Map(groups.flatMap(({ sessions }) =>
        sessions.map((session) => [session.id, this.#row(session, before.get(session.id))] as const)));
      const parts = groups.map((group) => [group.id, this.#group(group, this.#groups.get(group.id))] as const);
      this.#groups = new Map(parts);
      nav.setAttribute('aria-label', label);
      empty.textContent = emptyLabel;
      foot.textContent = legend;
      place(nav, [...parts.map(([, { root }]) => root), ...(this.#rows.size || !emptyLabel ? [] : [empty]), ...(legend ? [foot] : [])]);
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
      paintSession(button, session, this.props);
      return row;
    }
  };
}

const contents = new WeakMap<HTMLButtonElement, string>();

/** The name of a session, then what is said of it, in the order in which a screen reader says it. */
export function paintSession(button: HTMLButtonElement, session: ChatSession, props: SessionListProperties) {
  const doc = button.ownerDocument;
  button.classList.add(CLASS + '__item');
  button.classList.toggle(CLASS + '__item--active', session.id === props.activeId);
  button.dataset.sessionId = session.id;
  mark(button, 'aria-disabled', session.disabled && 'true');
  const { statusLabels, statusTones, statusSigns, labels } = props;
  const { id, title, status = '', note, agent, model, served, detail, facts = [], preview, unread, pendingCount, relativeTime } = session;
  const about = {
    note, agent, model, served, detail, preview, unread: unread && labels.unread, pending: pendingCount && labels.pending(pendingCount),
    time: relativeTime,
  };
  const name = statusLabels[status] ?? status;
  const tone = statusTones[status] ?? 'neutral';
  const shape = statusSigns[status] ?? 'dot';
  const said = JSON.stringify([title, name, tone, shape, about, facts, labels.progress]);
  if (said === contents.get(button)) return;
  contents.set(button, said);
  const own = (name: string, node: HTMLElement) => Object.assign(node, { id: `session-${id}-${name}` });
  const part = (name: keyof typeof about, className = `${CLASS}__${name}`) => {
    const text = about[name];
    return text ? [own(name, make(doc, 'span', className, text))] : [];
  };
  const state = name ? [own('state', signOf(doc, name, tone, shape))] : [];
  const time = part('time');
  time[0]?.prepend(make(doc, 'span', 'st-visually-hidden', `${labels.progress} `));
  const meta = make(doc, 'span', `${CLASS}__meta`);
  meta.append(...part('note'), ...part('agent'), ...part('model'), ...part('served'), ...part('detail'),
    ...facts.map((text, index) => own(`fact-${index}`, make(doc, 'span', `${CLASS}__fact`, text))));
  const last = make(doc, 'span', `${CLASS}__last`);
  last.append(...part('preview'), ...time);
  const end = make(doc, 'span', `${CLASS}__end`);
  end.append(...part('pending', 'st-badge'), ...part('unread'));
  button.replaceChildren(...state, make(doc, 'span', `${CLASS}__title`, title), meta, last, end);
  mark(button, 'aria-describedby', [...button.querySelectorAll('[id]')].map((node) => node.id).join(' '));
  mark(button, 'title', name);
}

function signOf(doc: Document, name: string, tone: Tone, shape: Shape): HTMLElement {
  const sign = make(doc, 'span', `${CLASS}__sign ${CLASS}__sign--${shape} ${CLASS}__sign--${tone}`);
  sign.setAttribute('role', 'img');
  sign.setAttribute('aria-label', name);
  sign.append(shape === 'dot' ? make(doc, 'span', `st-statusDot__dot st-statusDot__dot--${tone}`) : icon(doc, shape));
  return sign;
}
