import { element, listen } from '../ds/contract.ts';
import type { ChatArgument, ChatBlock, ChatMessage, ThreadAnchor, ThreadMethods, ThreadProperties } from '../ds/contract.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { localeOf, t } from '../i18n/text.ts';
import type { Given } from './answers.ts';
import { deliveryWords, parseAttachmentEcho, type Delivery } from './delivery.ts';
import { revisionOf } from './feed.ts';
import { surfaceOf } from './surface.ts';
import type { OlderState } from './history.ts';
import { spotIn } from './line.ts';
import type { Spot } from './line.ts';
import { plain } from './model.ts';
import type { Block, Message, Permission, Tool } from './model.ts';
import { chosenIn } from './questions.ts';
import type { Question } from './questions.ts';
import { askedOf, questionsTold, requestOf } from './request.ts';

export interface Reading {
  readonly revision?: unknown;
  readonly messages: readonly Message[];
  readonly deliveries?: readonly Delivery[];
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

export type RequestBlock = Extract<ChatBlock, { type: 'permission' }> & {
  readonly delivery?: MessageKey;
  readonly expiresAt?: number;
  /** What the agent asks, one after the other. All the answers leave together. */
  readonly questions?: readonly Question[];
};
/** One of the buttons of the card, or an answer to each of its questions. */
const offers = ({ choices, questions }: RequestBlock, value: string) =>
  choices.some((choice) => choice.value === value) || (questions !== undefined && chosenIn(questions, value) !== undefined);

// How a turn ended, when that needs a word.
const ENDS = new Map<string, MessageKey>([
  ['cancelled', 'chat.end.cancelled'], ['length', 'chat.end.length'], ['content_filter', 'chat.end.refused'], ['refused', 'chat.end.refused'],
  ['error', 'chat.end.failed'], ['failed', 'chat.end.failed'], ['unavailable', 'chat.end.failed'],
]);
// What an agent waits for, by the name of its tool. Any other tool waits for a permission.
const QUESTION = 'AskUserQuestion';
const ASKS = new Map<string, MessageKey>([[QUESTION, 'chat.ask.question'], ['ExitPlanMode', 'chat.ask.plan']]);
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

export interface ThreadSurface extends ThreadMethods, Pick<EventTarget, 'addEventListener'> {
  assign(value: ThreadProperties): void;
  hidden: boolean;
}

/** The conversation on the ds thread. It hands over numbers of this page, never an identifier. */
export function threadView(parent: HTMLElement, older: (byHand: boolean) => void,
  choose: (request: Permission, value: string) => void = () => {}, surface?: ThreadSurface) {
  const doc = parent.ownerDocument;
  const mount = surfaceOf(parent);
  const thread = surface ?? mount?.thread ?? element(parent, 'st-chat-thread');
  const historyStatus = Object.assign(doc.createElement('span'), { className: 'st-visually-hidden' });
  historyStatus.setAttribute('role', 'status');
  parent.append(historyStatus);
  const numbers = new Map<string, string>();
  const unfolded = new Set<string>();
  const asked = new Map<string, { readonly from: string; readonly args: readonly ChatArgument[] }>();
  const cards = new Map<string, { request: Permission; revision: unknown }>();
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
  listen(thread, 'st-permission-choice', ({ toolCallId, value }) => {
    const card = [...drawn.values()].flatMap(({ message }) => message.blocks).find(({ id }) => id === toolCallId);
    if (card?.type !== 'permission' || card.disabled || !offers(card, value)) return;
    const offer = cards.get(toolCallId);
    if (!offer) return;
    const { request, revision } = offer;
    const current = () => revisionOf(request) === revision && request.expiresAt > Date.now();
    if (mount) mount.answer(current, () => choose(request, value));
    else if (current()) choose(request, value);
  });

  /** What an open call asks: the same list as long as nothing is added to it. */
  function argsOf(id: string, { name, args: json }: Tool) {
    // A call without its start gives the end of a request, which says nothing to a person.
    if (!name || !unfolded.has(id)) return [];
    const from = localeOf(doc) + json;
    if (asked.get(id)?.from !== from) asked.set(id, { from, args: requestOf(json, t(doc, 'chat.file')) });
    return asked.get(id)!.args;
  }

  function blockOf(message: Message, block: Block, active: boolean, agent: string,
    separate: ReadonlySet<Tool>, covered: ReadonlySet<Tool>): ChatBlock {
    const id = numberOf(message, block);
    if (block.type === 'text') return { type: 'text', id, text: block.text, ...(block.cut ? { notice: t(doc, 'chat.truncated') } : {}) };
    if (block.type === 'tool-call') {
      const question = separate.has(block) ? questionsTold(block.args, unseen) : [];
      return {
        type: 'tool-call', id, toolCallId: id, toolName: block.name || t(doc, 'chat.tool'), summary: subjectOf(block.args),
        // A call can lack its result once its turn is over: it does not run any more.
        status: block.status === 'running' && !active && !question.length ? 'completed' : block.status,
        args: argsOf(id, block), result: block.result || undefined, truncated: block.cut, expanded: unfolded.has(id),
        statusLabels: { running: t(doc, 'chat.tool.running'), completed: t(doc, 'chat.tool.completed'), failed: t(doc, 'chat.tool.failed') },
        labels: { args: t(doc, 'chat.args'), result: t(doc, 'chat.result'), truncated: t(doc, 'chat.truncated') },
        ...(question.length ? { question: { args: question, instruction: t(doc, 'chat.ask.terminal') } } : {}),
        ...(covered.has(block) ? { coveredByQuestion: true } : {}),
      };
    }
    return permissionOf(message, block, agent);
  }

  const unseen = (code: string) => t(doc, 'chat.unseen', { code });
  const mayBePermission = ({ tool, detail }: Permission) => tool === 'unknown' && detail !== 'input needed';
  function callsNear(messages: readonly Message[], at: number) {
    return messages.slice(Math.max(0, at - 1), at + 1).filter(({ end }) => !end).flatMap(({ blocks }) => blocks)
      .filter((block): block is Tool => block.type === 'tool-call' && block.status === 'running');
  }
  /**
   * The questions of a request that is not answered here. It can say little of them, or not even that it asks one: the call that
   * still waits for its result then has them. The request can have a turn of its own, right after the one of its call.
   */
  function questionsOf(messages: readonly Message[], { key }: Message, request: Permission) {
    const { tool, target, cut } = request;
    if (tool !== QUESTION && tool !== 'unknown') return undefined;
    const at = messages.findIndex((message) => message.key === key);
    const calls = callsNear(messages, at);
    const questions = calls.filter(({ name }) => name === QUESTION);
    // The agent can wait for a permission of another call.
    if (mayBePermission(request) && questions.length < calls.length) return undefined;
    return [{ args: target, cut }, ...questions.length === 1 ? questions : []]
      .map(({ args, cut }) => ({ args: questionsTold(args, unseen), cut })).find(({ args }) => args.length);
  }

  const submittedFor = (message: Message, block: Permission, answer?: Given) =>
    message.key === reading!.messages.at(-1)?.key && !message.end && block.tool === QUESTION &&
      !block.outcome && block.expiresAt > Date.now() ? answer?.submitted : undefined;

  /** A request that waits. Once it is over, only what became of its answer stays. */
  function permissionOf(message: Message, block: Permission, agent: string): ChatBlock {
    const waits = reading!.requests.includes(block);
    // Told again, a request has another card: it is a new one, also under the finger.
    const id = number(JSON.stringify([message.key, block.key, block.card?.approvalId, block.card?.argsDigest,
      block.expiresAt, reading!.revision]));
    const answer = reading!.given?.(block);
    const { value: chosen, said = [], open = true, lost = false, refused } = answer ?? {};
    const submittedQuestion = submittedFor(message, block, answer);
    const who = agent || t(doc, 'chat.agent');
    const shown = {
      type: 'permission', id, toolCallId: id, toolName: block.tool, choices: [], controlled: true, cancelValue: null, disabled: true,
      detail: '', target: '', expiresAt: block.expiresAt,
      ...(said.length ? { status: t(doc, said), delivery: said[0] } : {}),
    } as const;
    if (!waits && !submittedQuestion) return { ...shown, labels: { title: '', fallbackAction: '' } };
    const answerable = reading!.answerable?.includes(block);
    const raw = refused?.request ?? submittedQuestion?.request ?? (answerable ? block.card?.request : undefined);
    const asked = raw ? askedOf(block.tool, raw, t(doc, 'chat.file'), unseen) : undefined;
    const read = asked ? undefined : questionsOf(reading!.messages, message, block);
    const tool = read ? QUESTION : block.tool;
    // The workstation knows that the agent waits, and not for what. It then gives the reason of the agent as it is.
    const known = tool !== 'unknown';
    const asks = ASKS.get(tool);
    const title = t(doc, asks ?? (known || block.detail !== 'input needed' ? 'chat.ask.permission' : 'chat.ask.answer'), { agent: who });
    if (asked && !refused && (answerable || submittedQuestion)) {
      if (answerable && open) cards.set(id, { request: block, revision: revisionOf(block) });
      const choices = asked.questions ? [{ value: 'deny', label: t(doc, 'chat.answer.none') }]
        : [{ value: 'allow-once', label: t(doc, 'chat.answer.once') }, { value: 'deny', label: t(doc, 'chat.answer.no') }];
      return { ...shown, ...asked, choices, disabled: !open, ...(open ? {} : { chosen }),
        labels: { title, more: t(doc, 'chat.answer.more'), fallbackAction: lost ? t(doc, 'chat.ask.terminal') : '' } };
    }
    const labels = { title, fallbackAction: t(doc, 'chat.ask.terminal') };
    if (read) return { ...shown, toolName: tool, args: read.args, ...(read.cut ? { notice: t(doc, 'chat.ask.cut') } : {}), labels };
    // Without a reason of the agent, it gives the name of the tool: the title says this one in plain words.
    const detail = asks && block.detail === block.tool ? '' : block.detail;
    return {
      ...shown, ...asked, detail: known ? detail : t(doc, 'chat.ask.unknown'), target: known && !asked ? block.target : '',
      ...(known && block.cut ? { notice: t(doc, 'chat.ask.cut') } : {}), labels,
    };
  }

  function messageOf(message: Message, active: boolean, agent: string,
    separate: ReadonlySet<Tool>, covered: ReadonlySet<Tool>, notice?: MessageKey): ChatMessage {
    const failure = ENDS.get(message.end ?? '');
    const blocks = message.blocks.map((block) => blockOf(message, block, active, agent, separate, covered));
    const [first] = blocks;
    const attached = message.role === 'user' && blocks.length === 1 && first?.type === 'text' && !first.notice
      ? parseAttachmentEcho(first.text) : undefined;
    if (attached && first?.type === 'text') blocks[0] = { ...first, text: attached.text };
    return {
      id: number(message.key), role: message.role, variant: 'code', blocks, files: attached?.files,
      status: active ? 'processing' : failure && message.end !== 'cancelled' ? 'failed' : 'completed',
      authorLabel: message.role === 'user' ? t(doc, 'chat.you') : agent || t(doc, 'chat.assistant'),
      ...(notice ? { notice: t(doc, notice) } : {}), ...(failure ? { outcome: t(doc, failure) } : {}),
    };
  }

  function render(next: Reading) {
    if (next.requests.length && next.revision === undefined) next = { ...next, revision: revisionOf(next.requests[0]) };
    const { messages, agent, working, requests, answerable, given } = next;
    const separate = new Set<Tool>();
    const represented = new Set<Tool>();
    const covered = new Set<Tool>();
    for (const request of requests) {
      if (request.tool !== QUESTION && request.tool !== 'unknown') continue;
      const at = messages.findIndex(({ blocks }) => blocks.includes(request));
      if (at === -1) continue;
      const calls = callsNear(messages, at);
      const questions = calls.filter(({ name }) => name === QUESTION);
      if (questions.length > 1 || (mayBePermission(request) && questions.length < calls.length)) {
        for (const question of questions) separate.add(question);
      }
      const answer = given?.(request);
      const raw = answer?.refused?.request ?? answer?.submitted?.request ??
        (answerable?.includes(request) ? request.card?.request : undefined);
      const match = questions.find(call => call.key === request.callKey);
      const offered = request.tool === QUESTION && raw && askedOf(QUESTION, raw, '', unseen)?.questions;
      if (offered && !answer?.refused) {
        if (match) represented.add(match);
        continue;
      }
      const read = questionsOf(messages, messages[at], request);
      const shown = read ? match ?? (questions.length === 1 ? questions[0] : undefined)
        : match && request.tool === QUESTION && !separate.has(match) ? match : undefined;
      if (shown) { covered.add(shown); represented.add(shown); }
    }
    for (const call of represented) separate.delete(call);
    const names = new Set(messages.map(({ key }) => key));
    gone = new Map(reading?.messages.filter(({ key }) => !names.has(key)).flatMap((message) =>
      message.blocks.filter(({ type }) => type === 'tool-call').map((block) => [block.key, numberOf(message, block)] as const)));
    reading = next;
    const kept: typeof drawn = new Map();
    const prior = new Map<string | undefined, ChatMessage[]>();
    const byKey = new Map<string, { delivery: ChatMessage['delivery']; files: ChatMessage['files'] }>();
    const inputKeys = new Map(messages.filter(message => message.inputId).map(message => [message.inputId, message.key]));
    for (const entry of next.deliveries ?? []) {
      const delivery = deliveryWords(doc, entry);
      const key = (entry.inputId ? inputKeys.get(entry.inputId) : undefined) ?? (entry.status === 'applied' ? entry.echo : undefined);
      const local = 'delivery:' + entry.id;
      if (key && names.has(key)) {
        numbers.set(key, number(local));
        byKey.set(key, { delivery, files: entry.files });
      } else if (!entry.echo || entry.status !== 'applied') {
        const after = names.has(entry.after ?? '') ? entry.after : entry.after === undefined ? undefined : '';
        const list = prior.get(after) ?? [];
        const id = number(local);
        const from = JSON.stringify([delivery, entry.files]);
        const before = drawn.get(local);
        const now: { from: string; message: ChatMessage } = before?.from === from ? before : { from, message: {
          id, role: 'user', variant: 'code', status: 'completed', authorLabel: t(doc, 'chat.you'),
          blocks: [{ id: number(local + ':text'), type: 'text', text: plain(entry.content) }], delivery, files: entry.files,
        } };
        kept.set(local, now);
        list.push(now.message);
        prior.set(after, list);
      }
    }
    const shown = [...(prior.get(undefined) ?? []), ...messages.flatMap((message, index) => {
      const active = working && index === messages.length - 1;
      const asks = (block: Permission) => {
        const waits = requests.includes(block);
        const answer = given?.(block);
        return [waits, answer?.refused && !waits ? undefined : answer, answerable?.includes(block), submittedFor(message, block, answer)] as const;
      };
      const blocks = message.blocks.filter((block) => block.type !== 'permission' || asks(block).some(Boolean));
      // The answer that has not begun is the pulse of the agent. A silent turn is nothing to read.
      if (!blocks.length && !active && !message.gap && !ENDS.has(message.end ?? '')) return prior.get(message.key) ?? [];
      const notice = message.gap ? 'chat.gap' : undefined;
      // A request can read its questions in the turn before.
      const earlier = blocks.some(({ type }) => type === 'permission') ? messages[index - 1]?.version : '';
      const local = byKey.get(message.key);
      const standalone = blocks.filter((block): block is Tool => block.type === 'tool-call' && separate.has(block));
      const hiddenHeadings = blocks.filter((block): block is Tool => block.type === 'tool-call' && covered.has(block));
      const from = [message.version, earlier, notice, active, agent, localeOf(doc), next.revision, JSON.stringify(local),
        JSON.stringify(standalone.map(({ key }) => key)), JSON.stringify(hiddenHeadings.map(({ key }) => key)),
        JSON.stringify(blocks.map((block) => block.type === 'permission' ? asks(block) : 0))].join();
      const before = drawn.get(message.key);
      const now = before?.from === from ? before : { from, message: messageOf({ ...message, blocks }, active, agent, separate, covered, notice) };
      if (now !== before && local) now.message = { ...now.message, delivery: local.delivery, files: local.files ?? now.message.files };
      kept.set(message.key, now);
      return [now.message, ...(prior.get(message.key) ?? [])];
    }), ...(prior.get('') ?? [])];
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
    get approval(): MessageKey {
      const blocks = [...drawn.values()].flatMap(({ message }) => message.blocks);
      const questions = blocks.filter((block): block is RequestBlock =>
        block.type === 'permission' && block.toolName === QUESTION && !!block.labels.title);
      const submitted = ({ delivery }: RequestBlock) => delivery === 'chat.answer.sent' || delivery === 'chat.answer.applied';
      const unanswered = questions.filter(block => !submitted(block));
      if (unanswered.some(block => block.choices.length)) return 'chat.question';
      if (unanswered.length || blocks.some(block => block.type === 'tool-call' && block.question)) return 'chat.ask.terminal';
      return questions.find(submitted)?.delivery ?? 'chat.approval';
    },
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
