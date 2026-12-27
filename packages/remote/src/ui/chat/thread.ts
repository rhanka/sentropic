import { element, listen } from '../ds/contract.ts';
import type { ChatArgument, ChatBlock, ChatMessage, ThreadAnchor } from '../ds/contract.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { localeOf, t } from '../i18n/text.ts';
import type { AnswerValue, Given } from './answers.ts';
import { make, place, spell } from '../ds/drawn.ts';
import type { OlderState } from './history.ts';
import { spotIn } from './line.ts';
import type { Spot } from './line.ts';
import { plain } from './model.ts';
import type { Block, Message, Permission, Tool } from './model.ts';
import { questionForm } from './question-form.ts';
import { askedOf, exact, requestOf } from './request.ts';
import type { QuestionGroup } from './request.ts';

export interface Reading {
  readonly messages: readonly Message[];
  /** The one who answers: « Claude ». Empty when unknown. */
  readonly agent: string;
  /** The last turn goes on. */
  readonly working: boolean;
  readonly older: OlderState;
  /** What the agent asks and still waits for. Any other request of these messages is over, or may be: it is nothing to read. */
  readonly requests: readonly Permission[];
  /** Those of them that can be answered here. Any other one is read here, and answered in the terminal. */
  readonly answerable?: readonly Permission[];
  /** What became of an answer that was given here. */
  readonly given?: (request: Permission) => Given | undefined;
}

// How a turn ended, when that needs a word.
const ENDS = new Map<string, MessageKey>([
  ['cancelled', 'chat.end.cancelled'], ['length', 'chat.end.length'], ['content_filter', 'chat.end.refused'], ['refused', 'chat.end.refused'],
  ['error', 'chat.end.failed'], ['failed', 'chat.end.failed'], ['unavailable', 'chat.end.failed'],
]);
// What an agent waits for, by the name of its tool. Any other tool waits for a permission.
const ASKS = new Map<string, MessageKey>([['AskUserQuestion', 'chat.ask.question'], ['ExitPlanMode', 'chat.ask.plan']]);
/** A line is as long as this at most. */
const LINE = 120;
// The argument that says what a call is about. Its text can be cut before the end.
const SUBJECT = /"(command|file_path|notebook_path|path|pattern|query|url|description)"\s*:\s*("(?:[^"\\]|\\.)*)/;

/** What a call is about, on one line: its command, or the name of its file. The arguments stay below, whole. */
export function subjectOf(args: string): string | undefined {
  const [, name, literal] = SUBJECT.exec(args) ?? [];
  if (!literal) return undefined;
  let text = '';
  try { text = JSON.parse(literal.replace(/\\u[0-9a-f]{0,3}$/i, '') + '"'); } catch { return undefined; }
  if (name.endsWith('path')) text = text.split(/[/\\]/).filter(Boolean).at(-1) ?? '';
  const line = [...plain(text).trim().split('\n', 1)[0]];
  // The cut leaves no part of a letter that is written out.
  return (line.length > LINE ? line.slice(0, LINE).join('').replace(/\\(?:u[0-9a-f]{0,3})?$/, '') : line.join('')) || undefined;
}

/** The conversation on the ds thread. It hands over numbers of this page, never an identifier. */
export function threadView(parent: HTMLElement, older: (byHand: boolean) => void, answer: () => void,
  choose: (request: Permission, value: AnswerValue) => void = () => {}) {
  const doc = parent.ownerDocument;
  const thread = element(parent, 'st-chat-thread');
  const historyStatus = Object.assign(doc.createElement('span'), { className: 'st-visually-hidden' });
  historyStatus.setAttribute('role', 'status');
  parent.append(historyStatus);
  const numbers = new Map<string, string>();
  const unfolded = new Set<string>();
  const asked = new Map<string, { readonly from: string; readonly args: readonly ChatArgument[] }>();
  const cards = new Map<string, Permission>();
  const questions = new Map<string, { block: Permission; groups: readonly QuestionGroup[]; given?: Given; offered: boolean }>();
  const forms = new Map<string, { locale: string; form: ReturnType<typeof questionForm> }>();
  let drawn = new Map<string, { readonly from: string; readonly message: ChatMessage }>();
  let reading: Reading | undefined;
  // The calls of the answers that have just left the screen. Another answer can tell one of them again: it is the same, and stays open.
  let gone = new Map<string, string>();
  const number = (key: string, former = 'part-' + (numbers.size + 1)) => {
    if (!numbers.has(key)) numbers.set(key, former);
    return numbers.get(key)!;
  };
  const numberOf = (message: Message, block: Block) => number(message.key + ' ' + block.key, gone.get(block.key));
  listen(thread, 'st-tool-toggle', ({ toolCallId, expanded }) => {
    if (expanded) unfolded.add(toolCallId); else { unfolded.delete(toolCallId); asked.delete(toolCallId); }
    drawn.clear();
    if (reading) render(reading);
  });
  listen(thread, 'st-thread-older', ({ byHand }) => older(byHand));
  listen(thread, 'st-permission-fallback', answer);
  listen(thread, 'st-permission-choice', ({ toolCallId, value }) => {
    const card = [...drawn.values()].flatMap(({ message }) => message.blocks).find(({ id }) => id === toolCallId);
    if (card?.type !== 'permission' || card.disabled || (value !== 'allow-once' && value !== 'deny') ||
        !card.choices.some((choice) => choice.value === value)) return;
    choose(cards.get(toolCallId)!, value);
  });

  /** What an open call asks: the same list as long as nothing is added to it. */
  function argsOf(id: string, { name, args: json }: Tool) {
    // A call without its start gives the end of a request, which says nothing to a person.
    if (!name || !unfolded.has(id)) return [];
    const from = localeOf(doc) + json;
    if (asked.get(id)?.from !== from) asked.set(id, { from, args: requestOf(json, t(doc, 'chat.file')) });
    return asked.get(id)!.args;
  }

  function blockOf(message: Message, block: Block, active: boolean, agent: string): ChatBlock {
    const id = numberOf(message, block);
    if (block.type === 'text') return { type: 'text', id, text: block.text, ...(block.cut ? { notice: t(doc, 'chat.truncated') } : {}) };
    if (block.type === 'tool-call') return {
      type: 'tool-call', id, toolCallId: id, toolName: block.name || t(doc, 'chat.tool'), summary: subjectOf(block.args),
      // A call can lack its result once its turn is over: it does not run any more.
      status: block.status === 'running' && !active ? 'completed' : block.status,
      args: argsOf(id, block), result: block.result || undefined, truncated: block.cut, expanded: unfolded.has(id),
      statusLabels: { running: t(doc, 'chat.tool.running'), completed: t(doc, 'chat.tool.completed'), failed: t(doc, 'chat.tool.failed') },
      labels: { args: t(doc, 'chat.args'), result: t(doc, 'chat.result'), truncated: t(doc, 'chat.truncated') },
    };
    return permissionOf(message, block, agent);
  }

  /** A request that waits. Once it is over, only what became of its answer stays. */
  function permissionOf(message: Message, block: Permission, agent: string): ChatBlock {
    const waits = reading!.requests.includes(block);
    // Told again, a request has another card: it is a new one, also under the finger.
    const id = number([message.key, block.key, block.card?.approvalId].join(' '));
    const given = reading!.given?.(block);
    const { value: chosen, said = [], open = true, lost = false } = given ?? {};
    const offered = waits && !!reading!.answerable?.includes(block);
    const request = offered ? block.card?.request : given?.request;
    const requested = request === undefined ? undefined : askedOf(block.tool, request, t(doc, 'chat.file'), unseen);
    if (requested?.groups) questions.set(id, { block, groups: requested.groups, given, offered });
    else questions.delete(id);
    const who = agent || t(doc, 'chat.agent');
    const shown = {
      type: 'permission', id, toolCallId: id, toolName: block.tool, choices: [], controlled: true, cancelValue: null, disabled: true,
      detail: '', target: '', ...(said.length ? { status: t(doc, said, { agent: who }) } : {}),
    } as const;
    if (!waits) return { ...shown, labels: { title: '', fallbackAction: '' } };
    // The workstation knows that the agent waits, and not for what. It then gives the reason of the agent as it is.
    const known = block.tool !== 'unknown';
    const asks = ASKS.get(block.tool);
    const title = t(doc, asks ?? (known || block.detail !== 'input needed' ? 'chat.ask.permission' : 'chat.ask.answer'), { agent: who });
    const asked = offered && requested;
    if (asked) {
      cards.set(id, block);
      const choices = asked.groups ? [{ value: 'deny', label: t(doc, 'chat.answer.none') }]
        : [{ value: 'allow-once', label: t(doc, 'chat.answer.once') }, { value: 'deny', label: t(doc, 'chat.answer.no') }];
      return { ...shown, args: asked.groups ? [] : asked.args, choices, disabled: !open,
        ...(typeof chosen === 'string' && !open ? { chosen } : {}),
        labels: { title, more: t(doc, 'chat.answer.more'), fallbackAction: t(doc, lost ? 'chat.ask.terminal' : 'chat.answer.others') } };
    }
    // Without a reason of the agent, it gives the name of the tool: the title says this one in plain words.
    const detail = asks && block.detail === block.tool ? '' : block.detail;
    return {
      ...shown, detail: known ? detail : t(doc, 'chat.ask.unknown'), target: known ? block.target : '',
      ...(known && block.cut ? { notice: t(doc, 'chat.ask.cut') } : {}), labels: { title, fallbackAction: t(doc, 'chat.ask.terminal') },
    };
  }

  function unseen(code: string) { return t(doc, 'chat.unseen', { code }); }

  function drawQuestions(messages: readonly ChatMessage[]) {
    const blocks = messages.flatMap(message => message.blocks.filter(block => block.type === 'permission'));
    const nodes = thread.querySelectorAll('.st-chatPermission');
    const active = new Set(blocks.map(({ id }) => id));
    for (const id of forms.keys()) if (!active.has(id)) forms.delete(id);
    for (const id of questions.keys()) if (!active.has(id)) questions.delete(id);
    for (const [at, { id }] of blocks.entries()) {
      const card = questions.get(id);
      if (!card) continue;
      const node = nodes[at];
      if (!node) continue;
      const { offered, given, groups } = card;
      const value = given?.value;
      const frame = node.querySelector('.st-chatPermission__request');
      if (frame && offered && !given?.applied) {
        const locale = localeOf(doc);
        let entry = forms.get(id);
        if (!entry || entry.locale !== locale) {
          const form = questionForm(doc, groups, { other: t(doc, 'chat.answer.other'), words: t(doc, 'chat.answer.words'),
            submit: t(doc, 'chat.answer.submit') }, answers => {
            const current = questions.get(id);
            if (current?.offered) choose(current.block, answers);
          }, typeof value === 'string' ? undefined : value);
          entry = { locale, form };
          forms.set(id, entry);
        }
        entry.form.enable(given?.open ?? true);
        if (entry.form.node.parentElement !== frame) frame.prepend(entry.form.node);
      } else forms.get(id)?.form.node.remove();

      let summary = node.querySelector('.st-chatPermission__answers');
      if (given && value && typeof value !== 'string' && (given.applied || !frame)) {
        summary ??= make(doc, 'div', 'st-chatPermission__answers');
        const title = make(doc, 'p', '', t(doc, given.applied ? 'chat.answer.submitted' : 'chat.answer.entry'));
        const list = make(doc, 'dl');
        value.forEach(({ options, words }, index) => {
          const group = groups[index];
          if (!group) return;
          const name = make(doc, 'dt');
          spell(name, group.question);
          list.append(name);
          for (const text of words === undefined ? options.map(option => group.options[option]?.label ?? '') : [exact(words, unseen)]) {
            const item = make(doc, 'dd');
            item.style.whiteSpace = 'pre-wrap';
            spell(item, text);
            list.append(item);
          }
        });
        place(summary, [title, list]);
        if (summary.parentElement !== node) node.append(summary);
      } else summary?.remove();
    }
  }

  function messageOf(message: Message, active: boolean, agent: string, notice?: MessageKey): ChatMessage {
    const failure = ENDS.get(message.end ?? '');
    return {
      id: number(message.key), role: message.role, variant: 'code', blocks: message.blocks.map((block) => blockOf(message, block, active, agent)),
      status: active ? 'processing' : failure && message.end !== 'cancelled' ? 'failed' : 'completed',
      authorLabel: message.role === 'user' ? t(doc, 'chat.you') : agent || t(doc, 'chat.assistant'),
      ...(notice ? { notice: t(doc, notice) } : {}), ...(failure ? { outcome: t(doc, failure) } : {}),
    };
  }

  function render(next: Reading) {
    const { messages, agent, working, requests, answerable, given } = next;
    const names = new Set(messages.map(({ key }) => key));
    gone = new Map(reading?.messages.filter(({ key }) => !names.has(key)).flatMap((message) =>
      message.blocks.filter(({ type }) => type === 'tool-call').map((block) => [block.key, numberOf(message, block)] as const)));
    reading = next;
    const kept: typeof drawn = new Map();
    const shown = messages.flatMap((message, index) => {
      const active = working && index === messages.length - 1;
      const asks = (block: Permission) => { const waits = requests.includes(block); return [waits, given?.(block), answerable?.includes(block)] as const; };
      const blocks = message.blocks.filter((block) => block.type !== 'permission' || asks(block).some(Boolean));
      // The answer that has not begun is the pulse of the agent. A silent turn is nothing to read.
      if (!blocks.length && !active && !message.gap && !ENDS.has(message.end ?? '')) return [];
      const notice = message.gap ? 'chat.gap' : undefined;
      const from = [message.version, notice, active, agent, localeOf(doc), JSON.stringify(blocks.map((block) => {
        if (block.type !== 'permission') return null;
        const [waits, given, offered] = asks(block);
        return [waits, given?.said, given?.applied, given?.open, given?.lost, offered];
      }))].join();
      const before = drawn.get(message.key);
      const now = before?.from === from ? before : { from, message: messageOf({ ...message, blocks }, active, agent, notice) };
      kept.set(message.key, now);
      return [now.message];
    });
    drawn = kept;
    const history = next.older === 'refused' ? t(doc, 'chat.olderUnavailable') : '';
    if (historyStatus.textContent !== history) historyStatus.textContent = history;
    thread.assign({
      label: t(doc, 'pane.conversation'), messages: shown, loadingOlder: next.older === 'loading',
      hasOlder: next.older === 'unknown' ? undefined : !['none', 'refused'].includes(next.older),
      labels: {
        latest: t(doc, 'chat.latest'), newActivity: t(doc, 'chat.new'), loadingOlder: t(doc, 'chat.olderLoading'),
        older: t(doc, next.older === 'failed' ? 'chat.olderFailed' : 'chat.older'),
      },
    });
    drawQuestions(shown);
  }

  /** What is read at this place, in its answer. */
  function spotAt({ messageId, blockId, character }: ThreadAnchor): (Spot & { readonly message: Message }) | undefined {
    const message = reading?.messages.find(({ key }) => numbers.get(key) === messageId);
    const block = message?.blocks.find((block) => numbers.get(message.key + ' ' + block.key) === blockId);
    return message && block && { message, block, character };
  }

  /** The same place once a newer reading is drawn. It can tell this text from further back, and as a part of another answer. */
  function followed(anchor: ThreadAnchor, spot: NonNullable<ReturnType<typeof spotAt>>): ThreadAnchor {
    const now = spotAt(anchor)?.block;
    if (now && (now.type !== 'text' || spot.block.type !== 'text' || now.text.startsWith(spot.block.text))) return anchor;
    const { key, role, blocks } = spot.message;
    const [same, others] = [true, false].map((named) => reading!.messages.filter((message) => message.role === role && (message.key === key) === named));
    for (const message of [...same, ...others]) {
      const found = spotIn(message.blocks, blocks, spot, message.key === key);
      if (found) return { ...anchor, messageId: number(message.key), blockId: numberOf(message, found.block), ...(found.character === undefined ? {} : { character: found.character }) };
    }
    return anchor;
  }
  return {
    render,
    /**
     * Draws while the person goes on reading the same line. At the end of the thread the element
     * follows by itself.
     */
    keep(place: ThreadAnchor | undefined, draw: () => void) {
      const anchor = place ?? (thread.atBottom ? null : thread.captureAnchor());
      const spot = anchor && spotAt(anchor);
      draw();
      if (anchor) thread.restoreAnchor(spot ? followed(anchor, spot) : anchor);
    },
    /** Where the person reads, or nothing at the end of the thread. */
    get place() { return thread.atBottom ? undefined : thread.captureAnchor() ?? undefined; },
    latest() { thread.scrollToLatest(); },
    focus() { thread.scrollToLatest({ focus: true }); },
    set hidden(value: boolean) { thread.hidden = value; },
  };
}
