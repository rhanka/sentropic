import type { SxData } from '../../trunk/index.js';
import {
  blocksText, fields, hasInlineImage, inlineImageTail, parseRecord, promptText, resultBlocks, resultText,
  string, visibleText, visibleTool, type Fields, type Line,
} from './claude-record.js';
import { extractText, splitText, wireId, wireToolName } from './wire-text.js';

export type TurnEvent = {
  [K in keyof SxData]: { readonly turnId: string; readonly kind: K; readonly data: SxData[K] };
}[keyof SxData];

type FinishReason = SxData['done']['finishReason'];
const FINISH = new Map<string, FinishReason>([
  ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'], ['refusal', 'content_filter'],
]);

/** Only results of visible tool calls may carry output. An orphan may be a sub-agent. */
export class ClaudeTurns {
  #turn: string | null = null;
  #ending: FinishReason | null = null;
  // Withholding can make the tails of the source and the display differ.
  // Keep at most one incomplete image marker from each.
  #textTail: string | null = null;
  #sourceTail = '';
  readonly #tools = new Set<string>();
  readonly #finished = new Set<string>();
  #preview: { id: string; text: string } | null = null;

  constructor(readonly sessionId: string, readonly cwd?: string) {}

  get endingSoon(): boolean { return this.#ending !== null; }

  preview(id: string, text: string): TurnEvent[] {
    if (!this.#turn || this.#ending || this.#finished.has(id) || this.#tools.size) return [];
    if (hasInlineImage((this.#textTail ?? '') + text) || hasInlineImage(this.#sourceTail + text)) return [];
    if (this.#preview && (this.#preview.id !== id || !text.startsWith(this.#preview.text))) return [];
    const delta = this.#preview ? text.slice(this.#preview.text.length) : (this.#textTail !== null ? '\n\n' : '') + text;
    this.#preview = { id, text };
    return splitText(delta).map(piece => ({ turnId: this.#turn!, kind: 'content_delta', data: { delta: piece } }));
  }

  end(reason: FinishReason = this.#ending ?? 'unknown'): TurnEvent[] {
    const turnId = this.#turn;
    this.#turn = this.#ending = null;
    this.#textTail = null;
    this.#sourceTail = '';
    this.#tools.clear();
    this.#preview = null;
    return turnId === null ? [] : [{ turnId, kind: 'done', data: { finishReason: reason } }];
  }

  read(line: Line): TurnEvent[] {
    if (line.oversized) return this.#oversized(line);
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
      const events = this.end(this.#ending ?? 'stop');
      this.#turn = id;
      const metadata = { messageId: id, ...extractText(prompt) };
      return [...events, { turnId: id, kind: 'status', data: { status: 'user_message', metadata } as SxData['status'] }];
    }

    const shown = blocks.filter(block =>
      (block.type === 'text' && visibleText(string(block.text))) ||
      visibleTool(block));
    // A marker can straddle text blocks or the end of an already sent preview.
    // Screen the complete visible text before slicing off that prefix.
    const whole = blocksText(shown);
    const joinsImage = !!this.#textTail && this.#textTail !== this.#sourceTail && hasInlineImage(this.#textTail + whole);
    const withholdText = hasInlineImage(this.#sourceTail + whole) || (!!this.#preview && joinsImage);
    const events: TurnEvent[] = [];
    if (shown.length || record.isApiErrorMessage) {
      if (!this.#turn) events.push({ turnId: id, kind: 'status', data: { status: 'started', metadata: {} } });
      this.#turn ??= id;
    }
    if (!this.#turn) return events;
    const turnId = this.#turn;
    for (const block of shown) {
      if (block.type === 'text') {
        const id = string(message.id);
        const final = visibleText(string(block.text));
        this.#sourceTail = inlineImageTail(this.#sourceTail + final);
        this.#finished.add(id);
        if (this.#finished.size > 64) this.#finished.delete(this.#finished.values().next().value!);
        if (withholdText) {
          if (this.#preview?.id === id) {
            this.#textTail = inlineImageTail((this.#textTail ?? '') + this.#preview.text);
            this.#preview = null;
          }
          continue;
        }
        // A URL parser ignores newlines. Separate two innocent pieces made
        // adjacent only by withholding, without losing the later text.
        const separator = this.#textTail === null ? '' : joinsImage ? ' \n\n' : '\n\n';
        let text = separator + final;
        if (this.#preview) {
          if (id !== this.#preview.id || !final.startsWith(this.#preview.text)) {
            this.#preview = null;
            return [{ turnId: 'view:display-gap', kind: 'status',
              data: { status: 'gap', metadata: { reason: 'display-conflict', liveBoundary: 0 } } }];
          }
          text = final.slice(this.#preview.text.length);
          this.#preview = null;
        }
        for (const delta of splitText(text)) events.push({ turnId, kind: 'content_delta', data: { delta } });
        this.#textTail = inlineImageTail((this.#textTail ?? '') + separator + final);
      } else {
        this.#textTail = null;
        this.#sourceTail = '';
        events.push(...this.#tool(turnId, block));
      }
    }
    if (record.isApiErrorMessage === true) {
      events.push({ turnId, kind: 'error', data: { code: 'failed' } });
      this.#ending = 'error';
    } else this.#ending = FINISH.get(string(message.stop_reason)) ?? null;
    return events;
  }

  #tool(turnId: string, block: Fields): TurnEvent[] {
    const toolCallId = wireId(string(block.id));
    this.#tools.add(toolCallId);
    const input = JSON.stringify(block.input ?? {});
    const preview = extractText(input, 16_384);
    const [argumentsText = '', ...rest] = splitText(preview.text);
    const events: TurnEvent[] = [{ turnId, kind: 'tool_call_start',
      data: { toolCallId, name: wireToolName(string(block.name)), argumentsText } }];
    rest.forEach((delta, index) => {
      const cut = preview.truncated && index === rest.length - 1
        ? { truncated: true as const, originalBytes: Buffer.byteLength(input) } : {};
      events.push({ turnId, kind: 'tool_call_delta', data: { toolCallId, delta, ...cut } });
    });
    return events;
  }

  #result(block: Fields): TurnEvent[] {
    const toolCallId = wireId(string(block.tool_use_id));
    if (!this.#turn || !this.#tools.delete(toolCallId)) return [];
    this.#textTail = null;
    this.#sourceTail = '';
    const { text: output, ...cut } = extractText(resultText(block));
    return [{ turnId: this.#turn, kind: 'tool_call_result', data: {
      toolCallId, output, isError: block.is_error === true, ...cut,
    } as SxData['tool_call_result'] }];
  }

  #oversized(line: Line): TurnEvent[] {
    // Never forward any text from a fragment, including an unverified identifier.
    const cut = { truncated: true as const, originalBytes: line.bytes };
    this.#turn ??= `at:${line.start}`;
    return [{ turnId: this.#turn, kind: 'content_delta', data: { delta: '', ...cut } }];
  }
}
