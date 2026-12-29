import { HEAD, holds, lineOf, placeOf, reaches, upTo } from './line.ts';
import type { ChatEvent, Fields } from './reader.ts';

// A `key` holds an identifier of the workstation. It stays inside the page: `thread.ts` gives the
// elements a number of its own. One that is on screen stays there, also when a newer reading names the same thing otherwise.
export interface Text { readonly type: 'text'; key: string; text: string; cut: boolean }
export interface Tool {
  readonly type: 'tool-call'; readonly key: string; name: string; args: string;
  status: 'running' | 'completed' | 'failed'; result?: string; cut: boolean;
}
export interface Permission {
  readonly type: 'permission'; readonly key: string; readonly tool: string; readonly target: string;
  /** Identity of the event even when a reread withdraws its handle. */
  readonly source?: string;
  readonly detail: string; readonly scope: string; readonly expiresAt: number; outcome?: string;
  /** Its texts are not whole: the terminal has the rest. */
  readonly cut: boolean;
  /** What an answer given here names, and the request as it came: `answers.ts`. Without it, the terminal answers. */
  readonly card?: { readonly approvalId: string; readonly argsDigest: string; readonly request: string };
}
export type Block = Text | Tool | Permission;

/** One side of a turn. */
export interface Message {
  key: string;
  readonly role: 'user' | 'assistant';
  readonly blocks: Block[];
  /** How the turn ended: `stop`, or a failure. */
  end?: string;
  /** Something is missing before this message. */
  gap?: boolean;
  /** Another one as soon as the content changes, and only then. */
  version: string;
}
type Turns = Map<string, Message>;
type Piece = Pick<ChatEvent, 'type' | 'streamId' | 'data'> & Partial<Pick<ChatEvent, 'sequence'>>;

/** What the page keeps of the live conversation, in characters. A block counts for some by itself. */
export const LIMIT = 2 ** 20;
const KEPT = LIMIT * 0.75;
const BLOCK = 512;
/** The same for the request of one call. A workstation tells 16 KiB of it at most. */
const REQUEST = 2 ** 16;
/** The positions in which an exact repeat is told from a conflict. */
const WINDOW = 512;
const EVENT = 65536;
/** The name of a tool. A workstation gives as many characters at most. */
const NAME = 64;
/** A text of a request: the workstation cuts it at 3,000 bytes, as they are written in its record, and ends it with « … ». */
const ASKED = 2_900;
const encoder = new TextEncoder();
const shortened = (words: string) => words.endsWith('…') && encoder.encode(JSON.stringify(words)).length > ASKED;
/** What an eye does not see, or what turns the order of the letters round. A line break and a tab are seen. */
export const UNSEEN = /((?![\n\t ])[\p{C}\p{Z}\p{DI}\u2800])/gu;
// They speak of the feed, not of a turn. The last one counts.
const NOTICES: readonly unknown[] = ['capabilities', 'delivery'];

let versions = 0;
const touch = (message: Message) => { message.version = String(++versions); return message; };
const cut = (data: Fields) => data.truncated === true;

function side(turns: Turns, role: Message['role'], turn: string): Message {
  const key = role + ':' + turn;
  const message = turns.get(key) ?? { key, role, blocks: [], version: '' };
  turns.set(key, message);
  return touch(message);
}

/**
 * What stands at one place of its answer, wherever a reading begins. A request does not: once it is over, it is not told again. Nor does
 * the end of a call whose beginning is not told: it stands where it comes.
 */
const placed = (block: Block) => block.type === 'text' || (block.type === 'tool-call' && block.name !== '');

function say(blocks: Block[], text: string, truncated: boolean) {
  const last = blocks.at(-1);
  if (last?.type === 'text') { last.text += text; last.cut ||= truncated; }
  // Two texts never follow each other: what comes before names a text, whatever its pieces were.
  else blocks.push({ type: 'text', key: 'after:' + (blocks.filter(placed).at(-1)?.key ?? ''), text, cut: truncated });
}

/** The request of a call goes on. Its start names its file: one that is too long loses its end. */
function ask(tool: Tool, more: string): Tool {
  const args = tool.args + more;
  tool.args = args.slice(0, REQUEST);
  tool.cut ||= args.length > REQUEST;
  return tool;
}

/** How a sign that is not seen is written out. */
export const written = (sign: string) => sign.replace(/[^]/g, (unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
/** The words of a call or of a request, as a person can judge them: what is not seen is written out, so a command never looks like another one. */
export const plain = (words: string) => words.replaceAll('\r\n', '\n').replace(UNSEEN, written);
const named = (name: string) => {
  const letters = [...name];
  return plain(letters.length > NAME ? letters.slice(0, NAME).join('') + '…' : name);
};

/** Adds one event to its turn. */
function reduce(turns: Turns, { type, streamId, sequence, data }: Piece): void {
  if (type === 'status') {
    if (data.state === 'user_message') {
      const { blocks } = side(turns, 'user', streamId);
      blocks.length = 0;
      say(blocks, String((data.message as Fields).content), cut(data));
      // The answer of the agent starts here, before its first word.
      side(turns, 'assistant', streamId);
    } else if (data.state === 'started') side(turns, 'assistant', streamId);
    else if (data.state === 'approval_required') {
      const { displayId, toolName, scope, expiresAt, approvalId, argsDigest } = data;
      const [name, target, detail] = [toolName, data.target, data.detail].map((words) => typeof words === 'string' ? words : '');
      const { blocks } = side(turns, 'assistant', streamId);
      const key = 'permission:' + displayId;
      const previous = blocks.findIndex(block => block.key === key);
      const request: Permission = {
        type: 'permission', key,
        ...(sequence === undefined ? {} : { source: JSON.stringify([streamId, sequence, displayId, argsDigest]) }),
        // Without one of the three, the page does not know what is asked.
        tool: name && target && detail ? named(name) : 'unknown',
        target: plain(target), detail: plain(detail), scope: String(scope), expiresAt: Number(expiresAt),
        cut: shortened(target) || shortened(detail),
        ...(typeof approvalId === 'string' && approvalId && typeof argsDigest === 'string' && argsDigest ? { card: { approvalId, argsDigest, request: target } } : {}),
      };
      if (previous === -1) blocks.push(request);
      else blocks[previous] = request;
    } else if (data.state === 'approval_resolved') {
      for (const message of turns.values()) for (const block of message.blocks) {
        if (block.key === 'permission:' + data.displayId && block.type === 'permission') { block.outcome = String(data.outcome); touch(message); }
      }
    }
    return;
  }
  const known = type === 'content_delta' || type === 'done' || type === 'error' || type.startsWith('tool_call_');
  if (!known) return;
  const message = side(turns, 'assistant', streamId);
  const { blocks } = message;
  if (type === 'content_delta') say(blocks, String(data.delta), cut(data));
  else if (type === 'done' || type === 'error') message.end = String(data.finishReason ?? data.code);
  else {
    const key = 'tool:' + data.tool_call_id;
    let tool = blocks.find((block): block is Tool => block.key === key);
    if (!tool) blocks.push(tool = { type: 'tool-call', key, name: '', args: '', status: 'running', cut: false });
    if (type === 'tool_call_start') { tool.name = named(String(data.name)); tool.args = ''; ask(tool, String(data.args ?? '')); }
    else if (type === 'tool_call_delta') ask(tool, String(data.delta));
    else if (type === 'tool_call_result' && tool.status === 'running') {
      const { status, output } = data.result as Fields;
      tool.status = status === 'completed' ? 'completed' : 'failed';
      tool.result = String(output);
    }
    tool.cut ||= cut(data);
  }
}

/** The turns of one older page, in its order. */
export function turnsOf(events: readonly Piece[]): Message[] {
  const turns: Turns = new Map();
  for (const event of events) reduce(turns, event);
  return [...turns.values()];
}

const AGAIN = ' +';
/** One name is given once. The first one that bears it keeps it. */
export function distinct<Part extends { readonly key: string }>(parts: readonly Part[]): Part[] {
  const taken = new Set<string>();
  return parts.map((part) => {
    let { key } = part;
    while (taken.has(key)) key += AGAIN;
    taken.add(key);
    return key === part.key ? part : { ...part, key };
  });
}

/** A page can end inside a turn that the next one goes on with: it is one turn. `older`: the names on screen are the ones of its head. */
function join(head: Message, tail: Message, older: boolean): Message {
  const blocks = head.blocks.map((block): Block => ({ ...block }));
  const places = new Map(blocks.map(({ key }, index) => [key, index]));
  for (const block of tail.blocks) {
    const last = blocks.at(-1);
    const at = places.get(block.key);
    if (block.type === 'text' && last?.type === 'text') {
      // The text on screen keeps its place in the page, also when it grows by its beginning.
      blocks[blocks.length - 1] = { ...block, key: (older ? last : block).key, text: last.text + block.text, cut: last.cut || block.cut };
    } else if (at !== undefined && block.type === 'tool-call') {
      const { name, args, cut } = blocks[at] as Tool;
      blocks[at] = ask({ ...block, name: block.name || name, args, cut: cut || block.cut }, block.args);
    } else blocks.push({ ...block });
  }
  // Each part names its first text alike. The one on screen keeps its name, the other one takes another.
  const named = older ? distinct(blocks) : distinct(blocks.reverse()).reverse();
  return { ...tail, key: (older ? head : tail).key, blocks: named, gap: head.gap || tail.gap, version: head.version + '+' + tail.version };
}

/** Parts of one conversation, oldest first. The names on screen stay: the ones of the last part or, with `older`, of the first one. */
export function joined(parts: readonly (readonly Message[])[], older = false): Message[] {
  const messages: Message[] = [];
  for (const part of parts) for (const [index, message] of part.entries()) {
    const last = messages.at(-1);
    // A part that begins with an answer goes on with the one above. It can name it otherwise, when the workstation has not read its question.
    const goesOn = !index && !message.gap && message.role === 'assistant' && last?.role === 'assistant' && last.end === undefined;
    if (last && (goesOn || last.key === message.key)) messages[messages.length - 1] = join(last, message, older);
    else messages.push(message);
  }
  return messages;
}

const weight = (block: Block) => BLOCK + (block.type === 'text' ? block.text.length
  : block.type === 'tool-call' ? block.args.length + (block.result?.length ?? 0) : block.target.length + block.detail.length);
const weigh = (messages: Iterable<Message>) =>
  [...messages].reduce((sum, { blocks }) => blocks.reduce((total, block) => total + weight(block), sum), 0);

/** A call without the end of its request that is told again: a reading can begin inside it. */
const without = (block: Block, again: Block | undefined): Block => block.type === 'tool-call' && again?.type === 'tool-call'
  ? { ...block, args: block.args.slice(0, Math.max(0, block.args.length - again.args.length)) } : block;

/**
 * What stays on screen above a newer reading: everything before the first thing that it tells again. It can begin inside an answer.
 * This one then goes on under the names that are on screen: the line that a person reads stays where it is.
 * `near`: the two follow each other, nothing is missing between them. `shown`: what was on screen, as older pages can go further back.
 */
export function above(shown: readonly Message[], newer: readonly Message[]): { messages: readonly Message[]; near: boolean; shown: readonly Message[] } {
  const [first] = newer;
  const inside = first?.role === 'assistant';
  const told = new Set(newer.map(({ key }) => key));
  // The name says nothing of the place where an answer begins. Its words do, if it has some.
  const at = shown.findIndex(({ key, blocks }) => told.has(key) && !(inside && key === first.key && lineOf(blocks)));
  const messages = at < 0 ? [...shown] : shown.slice(0, at);
  const met = at >= 0 && shown[at].key === first.key;
  let near = met && !shown[at].gap;
  for (let index = messages.length - 1; !met && messages[index]?.role === 'assistant'; index--) {
    const last = messages[index];
    const line = lineOf(last.blocks);
    // A request can have a turn of its own. It is told again as long as it waits, and then found by its name.
    if (!line) continue;
    const place = inside ? placeOf(line, lineOf(first.blocks), last.key === first.key) : undefined;
    // What was read without its question can be told again with it, under another name.
    const alone = !index || last.gap;
    if (place === undefined && !(alone && newer.some(({ role, blocks }) => role === 'assistant' && holds(lineOf(blocks), line)))) break;
    messages.length = index;
    if (place === undefined || place < 0) continue;
    const begin = first.blocks.find(placed);
    const { kept, text } = upTo(last.blocks, place, begin?.type === 'text' ? begin.text.length - begin.text.trimStart().length : 0);
    const blocks = kept.map((block) => without(block, first.blocks.find(({ key }) => key === block.key)));
    if (blocks.length) messages.push(touch({ ...last, blocks }));
    if (text && begin?.type === 'text') begin.key = text.key;
    first.key = last.key;
    near = blocks.length > 0 || !last.gap;
    break;
  }
  // What the site has lost can still be here. `near` says whether something is missing.
  if (messages.length) first.gap = undefined;
  // The oldest ones leave first: they can be asked for again.
  for (let size = weigh(messages); size > LIMIT;) size -= weigh([messages.shift()!]);
  return { messages, near, shown };
}

/**
 * How many of the turns on screen go before the end of a reading that stops inside them: to draw it would take words away, or tell
 * them twice. Without a number it only goes on after them. An answer of a few letters under another name can be any of them.
 */
export function stopsShort(newer: readonly Message[], shown: readonly Message[]): number | undefined {
  const [first] = newer;
  const last = shown.at(-1);
  const told = new Set(newer.map(({ key }) => key));
  const line = first?.role === 'assistant' ? lineOf(first.blocks) : '';
  // The last answer can go on much further: its name alone says nothing of the place.
  const named = shown.findIndex((message) => told.has(message.key) && !(line && message === last && message.key === first.key));
  const before = named < 0 ? shown : shown.slice(0, named);
  const alike = before.map(({ key, role, blocks }) => role === 'assistant' && placeOf(lineOf(blocks), line, key === first?.key) !== undefined).lastIndexOf(true);
  const at = alike < 0 ? named : alike;
  if (at >= 0) return at + 1;
  return line && line.length < HEAD && last && last.key !== first.key ? shown.length : undefined;
}

/**
 * Whether a newer reading has come back to the last words on screen. While the agent still writes, a question comes before its
 * answer, and a long text in several parts.
 */
export function tellsAgain(newer: readonly Message[], shown: readonly Message[]): boolean {
  const last = [...shown].reverse().find(({ blocks }) => lineOf(blocks));
  if (!last) return true;
  const again = newer.find(({ key }) => key === last.key) ?? newer.slice(0, 1).find(({ role }) => role === 'assistant');
  return again !== undefined && reaches(lineOf(last.blocks), lineOf(again.blocks));
}

/** The live conversation. `gap`: something is missing before its first event. */
export function projection(gap = false) {
  const turns: Turns = new Map();
  const positions = new Map<string, number>();
  const seen = new Map<string, string>();
  let capabilities: Fields | undefined;
  let missing = gap;
  let size = 0;
  let remembered = 0;

  const place = ({ streamId, sequence }: ChatEvent) => sequence + ' ' + streamId;
  // The site dates a message when it receives it: a repeat can carry another date.
  const content = ({ type, data }: ChatEvent) => JSON.stringify([type, data], (key, value) => key === 'createdAt' ? undefined : value);
  const notice = ({ type, data }: ChatEvent) => type === 'status' && NOTICES.includes(data.state);

  // The oldest blocks leave first, then the head of a text that is too long by itself.
  function trim() {
    size = weigh(turns.values());
    if (size <= LIMIT) return;
    while (size > KEPT) {
      const [[name, first], ...others] = turns;
      const [block] = first.blocks;
      if (others.length || first.blocks.length > 1) {
        first.blocks.shift();
        size -= block ? weight(block) : 0;
        if (!first.blocks.length && others.length) turns.delete(name);
      } else {
        if (block.type === 'text') block.text = block.text.slice(-KEPT);
        size = KEPT;
      }
    }
    const [first] = turns.values();
    first.gap = true;
    touch(first);
  }

  return {
    get messages(): readonly Message[] { return [...turns.values()]; },
    get capabilities() { return capabilities; },
    /** False for an exact repeat. A conflict or a missing position throws: only a new reading settles it. */
    apply(event: ChatEvent): boolean {
      const { streamId, sequence, data } = event;
      if (!streamId || !Number.isSafeInteger(sequence) || sequence <= 0 || !data) throw new Error('Invalid frame');
      const key = place(event);
      const value = content(event);
      if (seen.get(key) === value) return false;
      const last = positions.get(streamId);
      if (!notice(event) && last !== undefined && sequence !== last + 1) throw new Error('Sequence conflict');
      if (value.length > EVENT) throw new Error('Oversized event');
      if (data.state === 'gap') throw new Error('Source gap');
      seen.set(key, value);
      remembered += value.length;
      for (const [old, { length }] of seen) {
        if (seen.size <= WINDOW && remembered <= LIMIT) break;
        seen.delete(old);
        remembered -= length;
      }
      positions.set(streamId, Math.max(last ?? 0, sequence));
      if (notice(event)) { if (data.state === 'capabilities') capabilities = data; return true; }
      const known = turns.size;
      reduce(turns, event);
      if (turns.size > known && (missing || (last === undefined && sequence !== 1))) {
        [...turns.values()][known].gap = true;
        missing = false;
      }
      size += value.length;
      if (size > LIMIT) trim();
      return true;
    },
    /** Whether these events go on from what is here: they meet it, and none of them conflicts. */
    continues(events: readonly ChatEvent[]): boolean {
      const at = new Map(positions);
      let met = false;
      for (const event of events) {
        if (notice(event)) continue;
        const last = at.get(event.streamId);
        if (last === undefined ? !met || event.sequence !== 1 : event.sequence > last + 1) return false;
        if (last !== undefined && event.sequence <= last && seen.get(place(event)) !== content(event)) return false;
        met = true;
        at.set(event.streamId, Math.max(last ?? 0, event.sequence));
      }
      return met;
    },
  };
}
export type Projection = ReturnType<typeof projection>;
