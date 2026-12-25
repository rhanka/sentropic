import type { ChatArgument, ChatBlock, ChatChoice, ChatMessage, ElementEvents } from './contract.ts';
import { aloud, make, mark, place, spell, write } from './drawn.ts';
import { button as actionButton } from './controls.ts';
import { icon } from './icons.ts';

type Kind = ChatBlock['type'];
type BlockOf<Type extends Kind> = Extract<ChatBlock, { type: Type }>;
interface Part<Type extends Kind = Kind> { readonly node: HTMLElement; update(block: BlockOf<Type>): void }
/** `line`: what the person touched. */
type Toggle = (detail: ElementEvents['st-tool-toggle'], line: HTMLElement) => void;
type Say = <Type extends 'st-permission-choice' | 'st-permission-fallback'>(type: Type, detail: ElementEvents[Type]) => void;

function text(doc: Document): Part<'text'> {
  const node = make(doc, 'div', 'st-chatMessage__part');
  const words = make(doc, 'p', 'st-chatMessage__text');
  const notice = make(doc, 'p', 'st-chatMessage__notice');
  return {
    node,
    update(block) {
      write(words, block.text);
      notice.textContent = block.notice ?? '';
      place(node, block.notice ? [words, notice] : [words]);
    },
  };
}

/** A place that scrolls, also from the keyboard. */
function code(doc: Document, kind = '') {
  const node = make(doc, 'pre', 'st-chatCode' + kind);
  node.tabIndex = 0;
  node.setAttribute('role', 'group');
  return node;
}

/** One argument of a call: its name, then its text, or its lines in a frame. A line that is there stays when others come. */
function argument(doc: Document) {
  const node = make(doc, 'div', 'st-chatArgument');
  const name = make(doc, 'span', 'st-chatArgument__name');
  const words = make(doc, 'span', 'st-chatArgument__text');
  const frame = code(doc, ' st-chatCode--lines');
  let lines: HTMLElement[] = [];
  return {
    node,
    update(arg: ChatArgument, title: string) {
      spell(name, arg.name ?? '');
      if ('text' in arg) spell(words, arg.text);
      else {
        frame.setAttribute('aria-label', aloud(arg.name ?? title));
        lines = arg.lines.map(({ text, change }, at) => {
          const tag = change === 'removed' ? 'del' : change === 'added' ? 'ins' : 'span';
          const line = lines[at]?.localName === tag ? lines[at] : make(doc, tag, 'st-chatCode__line');
          spell(line, text);
          return line;
        });
        place(frame, lines);
      }
      place(node, [...(arg.name ? [name] : []), 'text' in arg ? words : frame]);
    },
  };
}

/** What a call asks. Each argument is found again by its name, and by its rank among those that have the same one. */
function request(doc: Document) {
  const node = make(doc, 'div', 'st-chatToolCall__args');
  let parts = new Map<string, ReturnType<typeof argument>>();
  let asked: readonly ChatArgument[] = [];
  return {
    node,
    update(args: readonly ChatArgument[], title: string) {
      if (args === asked) return;
      asked = args;
      const ranks = new Map<string, number>();
      parts = new Map(args.map((arg) => {
        const name = aloud(arg.name ?? '');
        ranks.set(name, (ranks.get(name) ?? 0) + 1);
        const key = ranks.get(name) + ' ' + name;
        const part = parts.get(key) ?? argument(doc);
        part.update(arg, title);
        return [key, part];
      }));
      place(node, [...parts.values()].map((part) => part.node));
    },
  };
}

const TONES = { running: 'info', completed: 'success', failed: 'error' } as const;

/** One line for a call. What was asked and what came back open under it. */
function tool(doc: Document, toggle: Toggle): Part<'tool-call'> {
  const node = make(doc, 'section', 'st-chatToolCall');
  const line = make(doc, 'button', 'st-chatToolCall__toggle');
  const chevron = make(doc, 'span', 'st-chatToolCall__chevron');
  const name = make(doc, 'span', 'st-chatToolCall__name');
  const summary = make(doc, 'span', 'st-chatToolCall__summary');
  const state = make(doc, 'span', 'st-statusDot st-chatToolCall__state');
  const dot = make(doc, 'span');
  const word = make(doc, 'span', 'st-statusDot__label');
  const body = make(doc, 'div', 'st-chatToolCall__body');
  const cut = make(doc, 'p', 'st-chatToolCall__notice');
  const section = (content: HTMLElement) => {
    const root = make(doc, 'div', 'st-chatToolCall__section');
    const label = make(doc, 'p', 'st-chatToolCall__sectionLabel');
    root.append(label, content);
    return { root, name(title: string) { label.textContent = title; } };
  };
  const [asked, output] = [request(doc), code(doc)];
  const [args, result] = [section(asked.node), section(output)];
  let shown: BlockOf<'tool-call'>;
  line.type = 'button';
  line.addEventListener('click', () => toggle({ toolCallId: shown.toolCallId, expanded: !shown.expanded }, line));
  chevron.append(icon(doc, 'chevron'));
  state.append(dot, word);
  line.append(chevron, name, summary, state);
  return {
    node,
    update(block) {
      shown = block;
      const { labels, status, expanded, truncated } = block;
      const said = block.statusLabels[status] ?? status;
      node.className = `st-chatToolCall st-chatToolCall--${status}`;
      name.textContent = block.toolName;
      summary.textContent = block.summary ?? '';
      word.textContent = said;
      dot.className = `st-statusDot__dot st-statusDot__dot--${TONES[status]}`;
      dot.classList.toggle('st-statusDot__dot--pulse', status === 'running');
      line.setAttribute('aria-label', [block.toolName, block.summary, said].filter(Boolean).join(' · '));
      line.setAttribute('aria-expanded', String(expanded));
      chevron.classList.toggle('st-chatToolCall__chevron--open', expanded);
      args.name(labels.args);
      asked.update(block.args, labels.args);
      result.name(labels.result);
      output.setAttribute('aria-label', labels.result);
      write(output, block.result ?? '');
      cut.textContent = truncated ? labels.truncated : '';
      const sections = [...(block.args.length ? [args.root] : []), ...(block.result ? [result.root] : [])];
      place(body, sections);
      place(node, [line, ...(expanded && sections.length ? [body] : []), ...(truncated ? [cut] : [])]);
    },
  };
}

/** What comes in sight takes no press for this long, nor one that began before: that finger was on its way to something else. */
const CALM_MS = 700;

/**
 * The whole request in one frame that scrolls, then the buttons that answer it. They stay in place, also when they are locked:
 * nothing else comes under a finger that taps twice.
 */
function answerForm(doc: Document, choose: (value: string) => void) {
  const win = doc.defaultView!;
  const frame = make(doc, 'div', 'st-chatPermission__request');
  const asked = request(doc);
  const end = make(doc, 'span', 'st-chatPermission__end');
  const actions = make(doc, 'div', 'st-chatPermission__actions');
  const more = make(doc, 'span', 'st-chatPermission__more');
  const below = make(doc, 'span');
  const buttons = new Map<string, HTMLButtonElement>();
  /** Since when each part is in sight. */
  const since = new Map<Element, number>();
  let press: { readonly on: Element; readonly at: number } | undefined;
  let read = false;
  let shown: BlockOf<'permission'> | undefined;
  frame.tabIndex = 0;
  frame.setAttribute('role', 'group');
  more.append(icon(doc, 'down'), below);
  const sight = new win.IntersectionObserver((entries) => {
    for (const { target, isIntersecting, intersectionRatio, time } of entries) {
      if (target === end) {
        frame.toggleAttribute('data-overflow', frame.scrollHeight > frame.clientHeight);
        read ||= intersectionRatio === 1;
      }
      else if (!isIntersecting) since.delete(target);
      else if (!since.has(target)) since.set(target, time);
    }
    more.classList.toggle('st-chatPermission__more--shown', !read);
  }, { threshold: [0, 1] });
  sight.observe(end);

  function build(value: string, kind: 'primary' | 'secondary'): HTMLButtonElement {
    const button = actionButton(doc, kind);
    sight.observe(button);
    // A key that is held down began long ago.
    const begin = (event: Event) => { press = { on: button, at: (event as KeyboardEvent).repeat ? -Infinity : event.timeStamp }; };
    button.addEventListener('pointerdown', begin);
    button.addEventListener('keydown', begin);
    button.addEventListener('click', ({ detail, timeStamp }) => {
      // The finger can have begun on what was here before. A screen reader taps without a finger and without a key.
      const at = press?.on === button ? press.at : detail ? -Infinity : timeStamp;
      press = undefined;
      if (!shown!.disabled && at - (since.get(button) ?? Infinity) >= CALM_MS) choose(value);
    });
    return button;
  }
  function button({ value, label }: ChatChoice, kind: 'primary' | 'secondary'): HTMLButtonElement {
    const node = buttons.get(value) ?? build(value, kind);
    buttons.set(value, node);
    spell(node, label);
    mark(node, 'aria-disabled', shown!.disabled && 'true');
    mark(node, 'aria-pressed', shown!.chosen === value && 'true');
    return node;
  }
  return {
    frame, actions,
    update(block: BlockOf<'permission'>) {
      // Buttons that come back are new under the finger.
      if (shown?.disabled && !block.disabled) for (const part of since.keys()) since.set(part, win.performance.now());
      shown = block;
      const { args = [], options = [], choices, labels, toolName } = block;
      frame.setAttribute('aria-label', toolName);
      asked.update(args, toolName);
      const list = options.flatMap((choice) => {
        const under = make(doc, 'p');
        spell(under, choice.description ?? '');
        return [button(choice, 'secondary'), ...(choice.description ? [under] : [])];
      });
      place(frame, [asked.node, ...list, end]);
      write(below, labels.more ?? '');
      const row = choices.map((choice, at) => button(choice, at < choices.length - 1 ? 'primary' : 'secondary'));
      place(actions, [...row.slice(0, -1), more, ...row.slice(-1)]);
    },
    close() { sight.disconnect(); },
  };
}

/** A request. With choices it is answered here, and its last button leads to the others. Without, that button leads to its answer. */
function permission(doc: Document, say: Say): Part<'permission'> {
  const node = make(doc, 'section', 'st-chatPermission');
  const title = make(doc, 'p', 'st-chatPermission__title');
  const reason = make(doc, 'p', 'st-chatPermission__reason');
  const target = code(doc, ' st-chatPermission__target');
  const notice = make(doc, 'p', 'st-chatPermission__notice');
  const status = make(doc, 'p', 'st-chatPermission__status');
  const button = actionButton(doc, 'ghost');
  button.classList.add('st-chatPermission__fallbackAction');
  let form: ReturnType<typeof answerForm> | undefined;
  let shown: BlockOf<'permission'>;
  node.setAttribute('role', 'group');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  button.type = 'button';
  button.addEventListener('click', () => say('st-permission-fallback', { toolCallId: shown.toolCallId }));
  return {
    node,
    update(block) {
      shown = block;
      const { labels, choices } = block;
      const here = choices.length > 0 || !!block.args;
      const wasFocused = node.contains(doc.activeElement);
      if (here) form ??= answerForm(doc, (value) => say('st-permission-choice', { toolCallId: shown.toolCallId, value }));
      else { form?.close(); form = undefined; }
      form?.update(block);
      mark(node, 'aria-label', labels.title);
      node.classList.toggle('st-chatPermission--waiting', !!labels.title && (choices.length > 0 || !here));
      title.textContent = labels.title;
      write(reason, block.detail);
      target.setAttribute('aria-label', block.toolName);
      write(target, block.target);
      notice.textContent = block.notice ?? '';
      write(status, block.status ?? '');
      button.classList.toggle('st-button--primary', !here && !block.status);
      button.classList.toggle('st-button--ghost', here || !!block.status);
      button.textContent = labels.fallbackAction;
      const when = (there: unknown, part?: HTMLElement) => there && part ? [part] : [];
      // The line of the answer is there before its first word: a screen reader says what comes in it.
      place(node, [...when(labels.title, title), ...when(block.detail, reason), ...when(block.target, target), ...when(block.notice, notice),
        ...when(here, form?.frame), ...when(here || block.status, status), ...when(choices.length, form?.actions), ...when(labels.fallbackAction, button)]);
      if (wasFocused && block.status && !node.contains(doc.activeElement)) status.focus({ preventScroll: true });
    },
  };
}

/** One turn of one side. A part that stays is never replaced: its focus and its scroll stay with it. */
export function messageView(doc: Document, toggle: Toggle, say: Say) {
  const node = make(doc, 'article');
  const above = make(doc, 'p', 'st-chatMessage__notice');
  const bubble = make(doc, 'div', 'st-chatMessage__bubble');
  const blocks = make(doc, 'div', 'st-chatMessage__blocks');
  const pulse = make(doc, 'span', 'st-chatMessage__pulse');
  const below = make(doc, 'p', 'st-chatMessage__outcome');
  const body = make(doc, 'div', 'st-chatMessage__body');
  pulse.setAttribute('aria-hidden', 'true');
  node.append(body);
  let parts = new Map<string, Part>();
  let drawn: ChatMessage | undefined;
  return {
    node,
    get parts(): ReadonlyMap<string, Part> { return parts; },
    /** The same message is not drawn again. */
    draw(message: ChatMessage) {
      if (message === drawn) return;
      drawn = message;
      const { role, status, notice, outcome } = message;
      const working = status === 'processing';
      node.className = `st-chatMessage st-chatMessage--code st-chatMessage--${role} st-chatMessage--${status}`;
      node.dataset.role = role;
      mark(node, 'data-align', role === 'user' && 'end');
      node.setAttribute('aria-label', message.authorLabel);
      // Live delivery updates must be announced while the turn is still active.
      node.setAttribute('aria-busy', String(working && !message.blocks.some(block => block.type === 'permission')));
      parts = new Map(message.blocks.map((block) => {
        const part = parts.get(block.id) ?? (block.type === 'text' ? text(doc) : block.type === 'tool-call' ? tool(doc, toggle) : permission(doc, say)) as Part;
        part.update(block);
        return [block.id, part];
      }));
      place(blocks, [...parts.values()].map((part) => part.node));
      // Show the pulse while waiting for the first content.
      place(bubble, [...(parts.size ? [blocks] : []), ...(working && !parts.size ? [pulse] : [])]);
      above.textContent = notice ?? '';
      below.textContent = outcome ?? '';
      place(body, [...(notice ? [above] : []), ...(parts.size || working ? [bubble] : []), ...(outcome ? [below] : [])]);
    },
  };
}
export type MessageView = ReturnType<typeof messageView>;
