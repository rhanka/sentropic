import { randomBytes } from 'node:crypto';
import { validateTrunkEnvelope, trunkRecordJcsBytes, TRUNK_DAY1_RECORD_MAX_BYTES } from '../../trunk/index.js';
import type { ClaudeSession } from './claude-session.js';
import type { ConversationChannel } from './journal.js';
import { readPage, type TranscriptPage } from './snapshot.js';

type Position = Pick<TranscriptPage, 'before' | 'prefix'>;
type Page = Pick<TranscriptPage, 'before' | 'prefix' | 'events' | 'partial'>;
const keys = new Set(['v', 't', 'ch', 's', 'sid', 'producer', 'requestId', 'before']);
const limits = { turns: 20, events: 48, bytes: 48 * 1024, ms: 100 };

/** The reader holds offsets. The peer only knows the next single-use cursor. */
export class History {
  #cursor: string | null = null;
  #position: Position | null;
  #pending?: { requestId: string; index: number; reads: number; page?: Page };

  constructor(readonly session: ClaudeSession, position: Position, readonly producer: string) {
    this.#position = position;
  }

  request(raw: unknown, channel: ConversationChannel): boolean {
    if (!validateTrunkEnvelope(raw).ok || this.#pending || !this.#position || !this.session.transcript) return false;
    const request = raw as Record<string, unknown>;
    const { requestId, sid, producer } = request;
    if (request.t !== 'x-sx-history' || request.ch !== channel.ch || sid !== channel.sid ||
        producer !== this.producer || request.before !== this.#cursor ||
        typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(requestId) ||
        Object.keys(request).some(key => !keys.has(key))) return false;
    this.#pending = { requestId, index: 0, reads: 0 };
    return true;
  }

  /** One bounded page. Advance only past records handed off under fresh consent. */
  async drain(channel: ConversationChannel, permitted: () => Promise<boolean>,
    send: (record: Record<string, unknown>) => Promise<boolean>): Promise<void> {
    const pending = this.#pending;
    if (!pending || !this.#position || !this.session.transcript || !await permitted()) return;
    if (!pending.page) {
      const result = await readPage(this.session.transcript, this.session.sessionId, limits,
        this.#position.before, undefined, this.session.cwd, this.#position.prefix).catch(() => null);
      if (!result) { this.#pending = undefined; return; }
      // One read per tick. On the third timeout send the empty page through the usual handoff.
      if (result.retry && ++pending.reads < 3) return;
      const { events, partial, before, prefix } = result;
      pending.page = { events, partial, before, prefix };
    }
    const { page, requestId } = pending;
    const before = page.before ? randomBytes(8).toString('hex') : null;
    const length = Math.max(1, page.events.length);
    while (pending.index < length) {
      const { index } = pending;
      const last = index === length - 1;
      const event = page.events[index];
      const record = { v: 1, t: 'x-sx-page', ch: channel.ch, sid: channel.sid, producer: this.producer, requestId,
        index, last, partial: page.partial, ...(last ? { before } : {}), ...(event ? { event } : {}) };
      const size = trunkRecordJcsBytes({ ...record, s: Number.MAX_SAFE_INTEGER }).byteLength;
      if (size > TRUNK_DAY1_RECORD_MAX_BYTES) { this.#pending = undefined; return; }
      if (!await permitted() || !await send(record)) return;
      pending.index++;
    }
    this.#cursor = before;
    this.#position = before ? { before: page.before, prefix: page.prefix } : null;
    this.#pending = undefined;
  }
}
