import { createHash } from 'node:crypto';
import type { SxData } from '../../trunk/index.js';
import {
  blocksText, fields, hasInlineImage, inlineImageTail, parseRecord, promptText, resultBlocks, resultText,
  string, visibleText, visibleTool, type Fields, type Line,
} from './claude-record.js';
import { extractText, splitText, wireId, wireToolName } from './wire-text.js';
import { LIVE_BYTES, livePiece, livePrefix, type LiveText } from './live-text.js';
import { screened } from './masking.js';
import { screenedEvent } from './wire-screen.js';

export type TurnEvent = {
  [K in keyof SxData]: { readonly turnId: string; readonly kind: K; readonly data: SxData[K] };
}[keyof SxData];

type FinishReason = SxData['done']['finishReason'];
const FINISH = new Map<string, FinishReason>([
  ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'], ['refusal', 'content_filter'],
]);

// A parked reader can verify exactly what its page has seen without
// retaining provisional words. Offsets and comparison both use UTF-16.
type Preview = Pick<LiveText, 'step' | 'attempt' | 'block'> & {
  length: number;
  digest: string;
  restore?: (prefix: string) => void;
};
const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest('hex');
function confirms(text: string, preview: Preview): boolean {
  const prefix = text.slice(0, preview.length);
  if (prefix.length !== preview.length || digest(prefix) !== preview.digest) return false;
  preview.restore?.(prefix);
  preview.restore = undefined;
  return true;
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
  readonly #tools = new Map<string, boolean>();
  #prompt = '';
  #lastFinished?: { step: number; text: string };
  #step = 0;
  #nextBlock = 0;
  #partial = false;
  #preview: Preview | null = null;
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

  parkPreview(restore: (prefix: string) => void): number {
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
    const event = screenedEvent(this.#turn, 'content_delta', { delta });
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
    return turnId === null ? [] : [screenedEvent(turnId, 'done', { finishReason: reason })];
  }

  read(line: Line): TurnEvent[] {
    if (line.oversized) return this.#preview ? this.#gap() : this.#oversized(line);
    const record = parseRecord(line, this.sessionId, this.cwd);
    if (!record) return [];
    if (record.type === 'system') return this.end(this.#ending ?? 'stop');
    const message = fields(record.message);
    const id = wireId(string(record.uuid) || `at:${line.start}`);
    const blocks = Array.isArray(message.content) ? message.content.map(fields) : [];
    if (record.type === 'user') {
      if (/^\[Request interrupted by user/.test(blocksText(message.content))) return this.end('cancelled');
      const results = resultBlocks(record, blocks);
      if (results.length) return results.flatMap(block => this.#result(block));
      const prompt = promptText(message.content);
      if (prompt === null) return [];
      if (this.#preview) return this.#gap();
      const events = this.end(this.#ending ?? 'stop');
      this.#turn = id;
      this.#prompt = string(record.promptId);
      const metadata = { messageId: id, ...extractText(screened(prompt)) };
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
      if (block.type === 'tool_use' && string(block.id)) this.#tools.set(wireId(string(block.id)), false);
    }
    for (let i = 0; i < shown.length; i++) {
      const block = shown[i]!;
      if (block.type === 'text') {
        // A password may follow its label by two newlines. Treat adjacent
        // paragraphs as one display unit, retaining original block indices.
        const paragraphs = [visibleText(string(block.text))];
        while (shown[i + 1]?.type === 'text') paragraphs.push(visibleText(string(shown[++i]!.text)));
        const raw = paragraphs.join('\n\n');
        this.#sourceTail = inlineImageTail(this.#sourceTail + raw);
        const final = screened(raw);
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
        for (const delta of splitText(text)) events.push(screenedEvent(turnId, 'content_delta', { delta }));
        this.#textTail = inlineImageTail((this.#textTail ?? '') + separator + final);
      } else {
        this.#textTail = null;
        this.#sourceTail = '';
        events.push(...this.#tool(turnId, block));
      }
    }
    if (record.isApiErrorMessage === true) {
      events.push(screenedEvent(turnId, 'error', { code: 'failed' }));
      this.#ending = 'error';
    } else this.#ending = FINISH.get(string(message.stop_reason)) ?? null;
    return events;
  }

  #tool(turnId: string, block: Fields): TurnEvent[] {
    const toolCallId = wireId(string(block.id));
    this.#tools.set(toolCallId, true);
    const input = screened(JSON.stringify(block.input ?? {}));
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

  #result(block: Fields): TurnEvent[] {
    const toolCallId = wireId(string(block.tool_use_id));
    const visible = this.#tools.get(toolCallId);
    if (this.#tools.delete(toolCallId) && !this.#tools.size) {
      this.#step++;
      this.#nextBlock = 0;
    }
    if (!this.#turn || !visible) return [];
    this.#textTail = null;
    this.#sourceTail = '';
    const { text: output, ...cut } = extractText(screened(resultText(block)));
    return [screenedEvent(this.#turn, 'tool_call_result', {
      toolCallId, output, isError: block.is_error === true, ...cut,
    } as SxData['tool_call_result'])];
  }

  #oversized(line: Line): TurnEvent[] {
    // Never forward any text from a fragment, including an unverified identifier.
    const cut = { truncated: true as const, originalBytes: line.bytes };
    this.#turn ??= `at:${line.start}`;
    return [screenedEvent(this.#turn, 'content_delta', { delta: '', ...cut })];
  }
}
