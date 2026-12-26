import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { SxData } from '../../trunk/index.js';
import {
  blocksText, fields, hasInlineImage, inlineImageTail, parseRecord, promptText, resultBlocks, resultText,
  string, visibleText, visibleTool, type Fields, type Line,
} from './claude-record.js';
import { extractText, screenedEvent, splitText, wireId, wireToolName } from './wire-text.js';
import { LIVE_BYTES, livePiece, livePrefix, type LiveText } from './live-text.js';
import { finishScreen, screenParts, TOO_LARGE } from './masking.js';

export type TurnEvent = {
  [K in keyof SxData]: { readonly turnId: string; readonly kind: K; readonly data: SxData[K] };
}[keyof SxData];

type FinishReason = SxData['done']['finishReason'];
const FINISH = new Map<string, FinishReason>([
  ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'], ['refusal', 'content_filter'],
]);

// Only the reader can attest a slice of a screened answer. Re-screening
// a slice alone loses context, such as a declaration in the previous piece.
const deltas = new WeakSet<object>();
export const isTurnDelta = (data: object) => deltas.has(data);
function contentDelta(turnId: string, delta: string) {
  const event = screenedEvent(turnId, 'content_delta', { delta });
  deltas.add(event.data);
  return event;
}

// A parked reader can verify exactly what its page has seen without
// retaining provisional words. Offsets and comparison both use UTF-16.
type Preview = Pick<LiveText, 'step' | 'attempt' | 'block'> & {
  length: number;
  digest: string;
  restore?: (slice: RestoreSlice) => void;
};
export type RestoreSlice = (turnId: string, start: number, end: number) => SxData['content_delta'];
const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest('hex');
function confirms(text: string, preview: Preview): boolean {
  const prefix = text.slice(0, preview.length);
  if (prefix.length !== preview.length || digest(prefix) !== preview.digest) return false;
  preview.restore?.((turnId, start, end) => contentDelta(turnId, prefix.slice(start, end)).data);
  preview.restore = undefined;
  return true;
}

// A join may either complete a credential or erase its word boundary.
// Keep normal paragraphs only when the exact join needed no redaction.
// Never reconstruct a command or a removed context tag from its pieces.
function* screenBlocks(text: string, content: unknown, keepLines = true) {
  if (!Array.isArray(content) || content.length < 2) return yield* screenParts(text);
  const parts = content.map(fields).filter(block => block.type === 'text').map(block => string(block.text));
  if (parts.length < 2 || parts.join('') !== text) return yield* screenParts(text);
  const safe = yield* screenParts(text, undefined, parts);
  if (!keepLines || safe !== text) return safe;
  return yield* screenParts(parts.join('\n'));
}

/** Only results of visible tool calls may carry output. An orphan may be a sub-agent. */
export class ClaudeTurns {
  #turn: string | null = null;
  #ending: FinishReason | null = null;
  // Withholding can make the tails of the source and the display differ.
  // Keep at most one incomplete image marker from each.
  #textTail: string | null = null;
  #sourceTail = '';
  // A hidden call also suspends live text, but cannot authorize a result.
  // Keep active pairings until their result, even if an opaque id leaves
  // the bounded reread cache. The lookup key never goes on the wire.
  readonly #tools = new Map<string, string | null>();
  #prompt = '';
  #lastFinished?: { step: number; text: string };
  #step = 0;
  #nextBlock = 0;
  #partial = false;
  #preview: Preview | null = null;
  #pendingBlock?: Pick<LiveText, 'step' | 'attempt' | 'block'>;
  #moreText = false;

  constructor(readonly sessionId: string, readonly cwd?: string) {}

  get hasOpenTool() { return this.#tools.size > 0; }
  get endingSoon(): boolean { return this.#ending !== null; }
  get turnId() { return this.#turn; }
  get promptId() { return this.#prompt; }
  get moreText() { return this.#moreText; }

  get liveStep() {
    return this.#preview && { prompt: this.#prompt, step: this.#preview.step };
  }

  parkPreview(restore: (slice: RestoreSlice) => void): number {
    if (!this.#preview) return 0;
    this.#preview.restore = restore;
    return this.#preview.length;
  }

  preview(update: LiveText, fits: (event: TurnEvent) => boolean = () => true): TurnEvent[] {
    this.#moreText = false;
    if (!this.#turn || !this.#prompt || this.#ending || this.#tools.size ||
        update.session !== this.sessionId || update.prompt !== this.#prompt) return [];
    const { step, attempt, block, text } = update;
    // Ignore late files even when a later block already has a preview.
    if (step < this.#step || (step === this.#step && block < this.#nextBlock)) return [];
    // A finished sentence can be republished throughout a wait. When the
    // prompt was in the snapshot, only a recorded tool result advances it.
    if (update.end && !this.#partial && step > this.#step) return [];
    const prior = this.#preview;
    if (prior && (prior.step !== step || prior.attempt !== attempt || prior.block !== block)) return this.#gap();
    // A step can open with unrecorded thinking. Once its rows have started,
    // wait for intervening blocks before showing a later one out of order.
    if (!prior && !this.#partial && step === this.#step && this.#nextBlock && block > this.#nextBlock) return [];
    // A fully withheld block leaves no preview to reconcile. Its successor
    // could be the rest of the value. Wait for the joined transcript row.
    const pending = this.#pendingBlock;
    if (pending?.step === step && pending.attempt === attempt && pending.block < block &&
        (step !== this.#step || pending.block >= this.#nextBlock)) return [];
    this.#pendingBlock = { step, attempt, block };
    const prefix = livePrefix(text, this.#sourceTail, this.#textTail ?? '', update.end);
    if (prefix === null) return [];
    // The same sentence can introduce two tools. Count it again only on a
    // confirmed step change, with the entire second sentence in hand.
    const last = this.#lastFinished;
    if (!prior && last?.text.startsWith(prefix) && (!update.end || this.#partial || step <= last.step)) return [];
    const value = (this.#textTail === null ? '' : '\n\n') + prefix;
    const sent = prior?.length ?? 0;
    if (prior && !confirms(value, prior)) return this.#gap();
    if (!prefix) return [];
    const delta = livePiece(value.slice(sent), update.end);
    if (!delta) return [];
    const event = contentDelta(this.#turn, delta);
    this.#moreText = true;
    if (!fits(event)) return [];
    const length = sent + delta.length;
    this.#moreText = length < value.length;
    this.#preview = { step, attempt, block, length, digest: digest(value.slice(0, length)) };
    return [event];
  }

  #gap(): TurnEvent[] {
    this.#preview = null;
    return [screenedEvent('view:display-gap', 'status',
      { status: 'gap', metadata: { reason: 'display-conflict', liveBoundary: 0 } })];
  }

  end(reason: FinishReason = this.#ending ?? 'unknown'): TurnEvent[] {
    if (this.#preview) return this.#gap();
    const turnId = this.#turn;
    this.#turn = this.#ending = null;
    this.#textTail = null;
    this.#sourceTail = '';
    this.#tools.clear();
    this.#step = this.#nextBlock = 0;
    this.#partial = false;
    this.#prompt = '';
    this.#lastFinished = undefined;
    this.#pendingBlock = undefined;
    return turnId === null ? [] : [screenedEvent(turnId, 'done', { finishReason: reason })];
  }

  read(line: Line): TurnEvent[] {
    return finishScreen(this.#translate(line));
  }

  async readAsync(line: Line): Promise<TurnEvent[]> {
    const work = this.#translate(line);
    for (let step = work.next(); ; step = work.next()) {
      if (step.done) return step.value;
      await setImmediate();
    }
  }

  *#translate(line: Line): Generator<void, TurnEvent[]> {
    if (line.oversized) return this.#preview ? this.#gap() : this.#oversized(line);
    const record = parseRecord(line, this.sessionId, this.cwd);
    if (!record) return [];
    if (record.type === 'system') return this.end(this.#ending ?? 'stop');
    const message = fields(record.message);
    const id = wireId(string(record.uuid) || `local:at:${line.start}`, this.sessionId);
    const blocks = Array.isArray(message.content) ? message.content.map(fields) : [];
    if (record.type === 'user') {
      if (/^\[Request interrupted by user/.test(blocksText(message.content))) return this.end('cancelled');
      const results = resultBlocks(record, blocks);
      if (results.length) {
        const events: TurnEvent[] = [];
        for (const block of results) events.push(...(yield* this.#result(block)));
        return events;
      }
      const prompt = promptText(message.content);
      if (prompt === null) return [];
      if (this.#preview) return this.#gap();
      const events = this.end(this.#ending ?? 'stop');
      this.#turn = id;
      this.#prompt = string(record.promptId);
      const metadata = { messageId: id, ...extractText(yield* screenBlocks(prompt, message.content)) };
      return [...events, screenedEvent(id, 'status', { status: 'user_message', metadata } as SxData['status'])];
    }

    // Claude can repeat the message's stop reason on the thinking row before its text.
    const first = blocks.find(block => block.type === 'text' || block.type === 'tool_use');
    if (this.#preview && (record.isApiErrorMessage || first?.type === 'tool_use' ||
        (first && !visibleText(string(first.text))) || (!blocks.length && message.stop_reason))) return this.#gap();
    const shown = blocks.filter(block =>
      (block.type === 'text' && visibleText(string(block.text))) ||
      visibleTool(block));
    // A marker can straddle text blocks or the end of an already sent preview.
    // Screen the complete visible text before slicing off that prefix.
    const whole = blocksText(shown);
    // A block boundary can bisect a credential, even its name. When the
    // joined text changes, emit that projection once, keeping tools visible.
    const multiple = shown.filter(block => block.type === 'text').length > 1;
    const joined = multiple ? yield* screenBlocks(whole, shown, false) : whole;
    let emitted = false;
    const joinsImage = !!this.#textTail && this.#textTail !== this.#sourceTail && hasInlineImage(this.#textTail + whole);
    const withholdText = hasInlineImage(this.#sourceTail + whole);
    if (this.#preview && (withholdText || joinsImage)) return this.#gap();
    const events: TurnEvent[] = [];
    if (shown.length || record.isApiErrorMessage) {
      if (!this.#turn) {
        this.#partial = true;
        this.#prompt = string(record.promptId);
        events.push(screenedEvent(id, 'status', { status: 'started', metadata: {} }));
      }
      this.#turn ??= id;
    }
    // The engine numbers all content blocks within a step, including
    // thinking and hidden tools. A transcript row can hold several.
    this.#nextBlock += blocks.length;
    if (!this.#turn) return events;
    const turnId = this.#turn;
    for (const block of blocks) {
      if (block.type === 'tool_use' && string(block.id)) this.#tools.set(digest(string(block.id)), null);
    }
    for (let i = 0; i < shown.length; i++) {
      const block = shown[i]!;
      if (block.type === 'text') {
        if (joined !== whole && emitted) continue;
        const paragraphs = [visibleText(string(block.text))];
        while (shown[i + 1]?.type === 'text') paragraphs.push(visibleText(string(shown[++i]!.text)));
        const raw = joined !== whole ? whole : paragraphs.join('\n\n');
        this.#sourceTail = inlineImageTail(this.#sourceTail + raw);
        const final = joined !== whole ? joined : yield* screenParts(raw);
        emitted = true;
        this.#lastFinished = { step: this.#preview?.step ?? this.#step, text: final.slice(0, LIVE_BYTES) };
        if (withholdText) continue;
        // A URL parser ignores newlines. Separate two innocent pieces made
        // adjacent only by withholding, without losing the later text.
        const separator = this.#textTail === null ? '' : joinsImage ? ' \n\n' : '\n\n';
        let text = separator + final;
        if (this.#preview) {
          const remaining = blocks.length - blocks.indexOf(block);
          if (blocks.length === 1 && Number.isSafeInteger(record.apiBlockIndex) &&
              record.apiBlockIndex !== this.#preview.block) return this.#gap();
          if (!this.#partial && (this.#step !== this.#preview.step ||
              this.#nextBlock - remaining !== this.#preview.block)) return this.#gap();
          if (!confirms(text, this.#preview)) return this.#gap();
          text = text.slice(this.#preview.length);
          // Only a page that began mid-turn needs the live coordinates.
          if (this.#partial) {
            this.#step = this.#preview.step;
            this.#nextBlock = this.#preview.block + remaining;
            this.#partial = false;
          }
          this.#preview = null;
        }
        for (const delta of splitText(text)) events.push(contentDelta(turnId, delta));
        this.#textTail = inlineImageTail((this.#textTail ?? '') + separator + final);
      } else {
        this.#textTail = null;
        this.#sourceTail = '';
        events.push(...(yield* this.#tool(turnId, block)));
      }
    }
    if (record.isApiErrorMessage === true) {
      events.push(screenedEvent(turnId, 'error', { code: 'failed' }));
      this.#ending = 'error';
    } else this.#ending = FINISH.get(string(message.stop_reason)) ?? null;
    return events;
  }

  *#tool(turnId: string, block: Fields): Generator<void, TurnEvent[]> {
    const toolCallId = wireId(string(block.id), this.sessionId);
    this.#tools.set(digest(string(block.id)), toolCallId);
    const input = yield* screenParts(JSON.stringify(block.input ?? {}));
    const preview = extractText(input, 16_384);
    const [argumentsText = '', ...rest] = splitText(preview.text);
    const events: TurnEvent[] = [screenedEvent(turnId, 'tool_call_start',
      { toolCallId, name: wireToolName(string(block.name)), argumentsText })];
    rest.forEach((delta, index) => {
      const cut = preview.truncated && index === rest.length - 1
        ? { truncated: true as const, originalBytes: Buffer.byteLength(input) } : {};
      events.push(screenedEvent(turnId, 'tool_call_delta', { toolCallId, delta, ...cut }));
    });
    return events;
  }

  *#result(block: Fields): Generator<void, TurnEvent[]> {
    const lookup = digest(string(block.tool_use_id));
    const toolCallId = this.#tools.get(lookup);
    if (this.#tools.delete(lookup) && !this.#tools.size) {
      this.#step++;
      this.#nextBlock = 0;
    }
    if (!this.#turn || !toolCallId) return [];
    this.#textTail = null;
    this.#sourceTail = '';
    const { text: output, ...cut } = extractText(yield* screenBlocks(resultText(block), block.content));
    return [screenedEvent(this.#turn, 'tool_call_result', {
      toolCallId, output, isError: block.is_error === true, ...cut,
    } as SxData['tool_call_result'])];
  }

  #oversized(line: Line): TurnEvent[] {
    // Never forward any text from a fragment, including an unverified identifier.
    this.#turn ??= wireId(`local:at:${line.start}`, this.sessionId);
    return [contentDelta(this.#turn, TOO_LARGE)];
  }
}
