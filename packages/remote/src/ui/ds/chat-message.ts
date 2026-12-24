import type { ChatArgument, ChatBlock, ChatMessage, ElementEvents } from './contract.ts';
import { make, mark, place, write } from './drawn.ts';
import { icon } from './icons.ts';

type Kind = ChatBlock['type'];
type BlockOf<Type extends Kind> = Extract<ChatBlock, { type: Type }>;
interface Part<Type extends Kind = Kind> { readonly node: HTMLElement; update(block: BlockOf<Type>): void }
/** `line`: what the person touched. */
type Toggle = (detail: ElementEvents['st-tool-toggle'], line: HTMLElement) => void;
type Answer = (detail: ElementEvents['st-permission-fallback']) => void;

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
      write(name, arg.name ?? '');
      if ('text' in arg) write(words, arg.text);
      else {
        frame.setAttribute('aria-label', arg.name ?? title);
        lines = arg.lines.map(({ text, change }, at) => {
          const tag = change === 'removed' ? 'del' : change === 'added' ? 'ins' : 'span';
          const line = lines[at]?.localName === tag ? lines[at] : make(doc, tag, 'st-chatCode__line');
          write(line, text);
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
        const { name = '' } = arg;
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

/** A request that is read here and answered elsewhere: its button leads there. */
function permission(doc: Document, answer: Answer): Part<'permission'> {
  const node = make(doc, 'section', 'st-chatPermission');
  const title = make(doc, 'p', 'st-chatPermission__title');
  const reason = make(doc, 'p', 'st-chatPermission__reason');
  const target = code(doc, ' st-chatPermission__target');
  const notice = make(doc, 'p', 'st-chatPermission__notice');
  const button = make(doc, 'button', 'st-button st-button--sm st-button--primary st-chatPermission__fallbackAction');
  let shown: BlockOf<'permission'>;
  node.setAttribute('role', 'group');
  button.type = 'button';
  button.addEventListener('click', () => answer({ toolCallId: shown.toolCallId }));
  return {
    node,
    update(block) {
      shown = block;
      const { labels } = block;
      node.setAttribute('aria-label', labels.title);
      title.textContent = labels.title;
      write(reason, block.detail);
      target.setAttribute('aria-label', block.toolName);
      write(target, block.target);
      notice.textContent = block.notice ?? '';
      button.textContent = labels.fallbackAction;
      place(node, [title, ...(block.detail ? [reason] : []), ...(block.target ? [target] : []), ...(block.notice ? [notice] : []), button]);
    },
  };
}

/** One turn of one side. A part that stays is never replaced: its focus and its scroll stay with it. */
export function messageView(doc: Document, toggle: Toggle, answer: Answer) {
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
      node.setAttribute('aria-busy', String(working));
      parts = new Map(message.blocks.map((block) => {
        const part = parts.get(block.id) ?? (block.type === 'text' ? text(doc) : block.type === 'tool-call' ? tool(doc, toggle) : permission(doc, answer)) as Part;
        part.update(block);
        return [block.id, part];
      }));
      place(blocks, [...parts.values()].map((part) => part.node));
      place(bubble, [...(parts.size ? [blocks] : []), ...(working ? [pulse] : [])]);
      above.textContent = notice ?? '';
      below.textContent = outcome ?? '';
      place(body, [...(notice ? [above] : []), ...(parts.size || working ? [bubble] : []), ...(outcome ? [below] : [])]);
    },
  };
}
export type MessageView = ReturnType<typeof messageView>;
