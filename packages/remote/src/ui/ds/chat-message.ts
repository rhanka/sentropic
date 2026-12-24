import type { ChatArgument, ChatBlock, ChatMessage, ElementEvents } from './contract.ts';
import { make, mark, place, write } from './drawn.ts';
import { icon } from './icons.ts';

type Kind = ChatBlock['type'];
type BlockOf<Type extends Kind> = Extract<ChatBlock, { type: Type }>;
interface Part<Type extends Kind = Kind> { readonly node: HTMLElement; update(block: BlockOf<Type>): void }
/** `line`: what the person touched. */
type Toggle = (detail: ElementEvents['st-tool-toggle'], line: HTMLElement) => void;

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

/** One argument of a call: its name, then its text, or its lines in a frame. */
function argument(doc: Document, arg: ChatArgument, title: string) {
  const node = make(doc, 'div', 'st-chatArgument');
  if (arg.name) node.append(make(doc, 'span', 'st-chatArgument__name', arg.name));
  if ('text' in arg) node.append(make(doc, 'span', 'st-chatArgument__text', arg.text));
  else {
    const frame = code(doc, ' st-chatCode--lines');
    frame.setAttribute('aria-label', arg.name ?? title);
    frame.append(...arg.lines.map(({ text, change }) =>
      make(doc, change === 'removed' ? 'del' : change === 'added' ? 'ins' : 'span', 'st-chatCode__line', text)));
    node.append(frame);
  }
  return node;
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
  const [list, output] = [make(doc, 'div', 'st-chatToolCall__args'), code(doc)];
  const [args, result] = [section(list), section(output)];
  let asked: readonly ChatArgument[] = [];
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
      if (block.args !== asked) list.replaceChildren(...block.args.map((arg) => argument(doc, arg, labels.args)));
      asked = block.args;
      result.name(labels.result);
      output.setAttribute('aria-label', labels.result);
      write(output, block.result ?? '');
      cut.textContent = truncated ? labels.truncated : '';
      const sections = [...(asked.length ? [args.root] : []), ...(block.result ? [result.root] : [])];
      place(body, sections);
      place(node, [line, ...(expanded && sections.length ? [body] : []), ...(truncated ? [cut] : [])]);
    },
  };
}

/** A request that is read here and answered elsewhere: it has no button. */
function permission(doc: Document): Part<'permission'> {
  const node = make(doc, 'section', 'st-chatPermission');
  return {
    node,
    update({ labels, toolName, target, detail, scope, value, fallbackReason }) {
      const line = (part: string, content: string) => make(doc, 'p', `st-chatPermission__${part}`, content);
      const term = (label: string, content: string) => {
        const row = make(doc, 'div');
        row.append(make(doc, 'dt', '', label), make(doc, 'dd', '', content));
        return row;
      };
      const terms = make(doc, 'dl', 'st-chatPermission__terms');
      // The scope adds nothing when the target already says it.
      terms.append(term(labels.tool, toolName), term(labels.target, target.includes(scope) ? target : `${target} (${scope})`));
      node.className = `st-chatPermission st-chatPermission--${value ? 'resolved' : 'pending'}`;
      node.replaceChildren(line('title', labels.title), line('reason', detail), terms, ...(value
        ? [line('status', `${labels.decision} ${value}`)]
        : [line('fallbackReason', fallbackReason), line('fallbackAction', labels.fallbackAction)]));
    },
  };
}

/** One turn of one side. A part that stays is never replaced: its focus and its scroll stay with it. */
export function messageView(doc: Document, toggle: Toggle) {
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
        const part = parts.get(block.id) ?? (block.type === 'text' ? text(doc) : block.type === 'tool-call' ? tool(doc, toggle) : permission(doc)) as Part;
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
