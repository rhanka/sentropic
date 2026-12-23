import { randomBytes } from 'node:crypto';
import { validateTrunkEnvelope, trunkRecordJcsBytes, TRUNK_DAY1_RECORD_MAX_BYTES } from '../../trunk/index.js';
import type { ClaudeSession } from './claude-session.js';
import type { ConversationChannel } from './journal.js';
import { readPage, type TranscriptPage } from './snapshot.js';

type Position = Pick<TranscriptPage, 'before' | 'prefix'>;
const keys = new Set(['v', 't', 'ch', 's', 'sid', 'producer', 'requestId', 'before']);
const limits = { turns: 20, events: 48, bytes: 48 * 1024, ms: 100 };

/** The reader holds offsets. The peer only knows the next single-use cursor. */
export class History {
  #cursor: string | null = null;
  #position: Position | null;
  #busy = false;

  constructor(readonly session: ClaudeSession, position: Position, readonly producer: string) {
    this.#position = position;
  }

  async request(raw: unknown, channel: ConversationChannel, permitted: () => Promise<boolean>): Promise<void> {
    if (!validateTrunkEnvelope(raw).ok || this.#busy || !this.#position || !this.session.transcript) return;
    const request = raw as Record<string, unknown>;
    const { requestId, sid, producer } = request;
    if (request.t !== 'x-sx-history' || request.ch !== channel.ch || sid !== channel.sid ||
        producer !== this.producer || request.before !== this.#cursor ||
        typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(requestId) ||
        Object.keys(request).some(key => !keys.has(key))) return;
    this.#busy = true;
    try {
      if (!await permitted()) return;
      const page = await readPage(this.session.transcript, this.session.sessionId, limits,
        this.#position.before, undefined, this.session.cwd, this.#position.prefix);
      if (!page) return;
      const before = page.before ? randomBytes(8).toString('hex') : null;
      const length = Math.max(1, page.events.length);
      for (let index = 0; index < length; index++) {
        const last = index === length - 1;
        const event = page.events[index];
        const record = { v: 1, t: 'x-sx-page', ch: channel.ch, sid, producer, requestId,
          index, last, partial: page.partial, ...(last ? { before } : {}), ...(event ? { event } : {}) };
        const size = trunkRecordJcsBytes({ ...record, s: Number.MAX_SAFE_INTEGER }).byteLength;
        if (size > TRUNK_DAY1_RECORD_MAX_BYTES || !await permitted()) return;
        let sent = false;
        await channel.handoff(current => { sent = channel.send(record, current) > 0; });
        if (!sent) return;
      }
      this.#cursor = before;
      this.#position = before ? { before: page.before, prefix: page.prefix } : null;
    } finally { this.#busy = false; }
  }
}
