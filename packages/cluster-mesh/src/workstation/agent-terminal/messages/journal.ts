// SPDX-License-Identifier: Apache-2.0
import type { PeerMessage, MailKey, MailState, SendIntent, SessionRecord } from '../types.js';

export const mailKey = ({ box, from, id }: MailKey): string => JSON.stringify([box, from, id]);

/** Rebuilt from the session journal. Display and taking a conductor turn are separate effects. */
export class MailJournal {
  private received = new Set<string>();
  private pending = new Map<string, PeerMessage>();
  private displayed = new Set<string>();
  private uncertain = new Map<string, SendIntent>();

  apply(record: SessionRecord, address?: string): void {
    switch (record.type) {
      case 'received': {
        const key = mailKey(record.message);
        if (!this.received.has(key)) this.pending.set(key, record.message);
        this.received.add(key);
        break;
      }
      case 'displayed': this.displayed.add(mailKey(record.key)); break;
      case 'handled': this.finish(record.key); break;
      case 'prompt':
        // The prompt itself commits the batch before the first model call.
        if (record.origin?.from === 'messages') for (const { id, from, box = address } of record.origin.messages)
          if (box) this.finish({ box, from, id });
        break;
      case 'send-intent': this.uncertain.set(record.attempt, record); break;
      case 'send-cancelled':
      case 'sent': if ('attempt' in record) this.uncertain.delete(record.attempt); break;
    }
  }

  private finish(message: MailKey): void {
    const key = mailKey(message);
    this.received.add(key);
    this.pending.delete(key);
    this.displayed.delete(key);
  }

  state(): MailState {
    return { received: new Set(this.received), pending: [...this.pending.values()],
      displayed: new Set(this.displayed), uncertain: [...this.uncertain.values()] };
  }
}
