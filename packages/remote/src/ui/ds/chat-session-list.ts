import type { ChatSession, SessionListProperties, Shape, Tone } from './contract.ts';
import { make, mark } from './drawn.ts';
import { icon } from './icons.ts';

const CLASS = 'st-chatSessionList';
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
