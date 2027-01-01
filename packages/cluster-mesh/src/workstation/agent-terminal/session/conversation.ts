// SPDX-License-Identifier: Apache-2.0
import { MailJournal } from '../messages/journal.js';
import { visibleLine } from '../terminal/visible.js';
import type { Exchange, HandResult, Schedule, SessionBlock, SessionMessage, SessionRecord, Work } from '../types.js';

const calls = (message?: SessionMessage) => message?.role === 'assistant' && typeof message.content !== 'string'
  ? message.content.flatMap(block => block.type === 'tool_use' ? [block] : []) : [];

export const HOUR = 3_600_000;

/** The conversation told by the records of a journal. One path serves a stop, a crash, a resume and a model change. */
export class Conversation {
  private messages: SessionMessage[] = [];
  // Retain raw indices for summary records written before unanswered failures were filtered.
  private skipped = new Set<number>();
  /** Length of `messages` when the current turn started. */
  private base = 0;
  private intents = new Map<string, string>();
  private outcomes = new Map<string, HandResult>();
  /** A turn started and did not end. */
  open = false;
  turns = 0;
  lastSkippedTurn = 0;
  title = '';
  model: string | null = null;
  conductor = false;
  schedule: Schedule | null = null;
  private scheduled = false;
  mail = new MailJournal();
  exchanges: Exchange[] = [];
  work: Work[] = [];
  addresses: { instance: string; since: number }[] = [];

  private worked(at: number, more: Partial<Work>): void {
    this.work = [...this.work.filter((one) => one.at > at - HOUR), { at, turns: 0, sent: 0, tokens: 0, ...more }];
  }

  apply(record: SessionRecord & { at?: string }): void {
    const at = Date.parse(record.at ?? '') || 0;
    this.mail.apply(record, this.addresses.at(-1)?.instance);
    switch (record.type) {
      case 'open': this.conductor = record.conductor === true; break;
      case 'switch': this.model = record.model; break;
      case 'schedule': {
        const plan = record.plan;
        if (plan !== null && (!Number.isSafeInteger(plan.minutes) || plan.minutes < 5 || plan.minutes > 1440
          || typeof plan.instruction !== 'string' || !plan.instruction.trim() || !Number.isSafeInteger(plan.next)
          || (plan.last !== undefined && !['pending', 'done', 'failed', 'stopped'].includes(plan.last))))
          throw new Error('Invalid loop');
        this.schedule = plan;
        break;
      }
      case 'tick':
        if (!this.schedule || !Number.isSafeInteger(record.next)) throw new Error('Invalid loop deadline');
        this.schedule = { ...this.schedule, next: record.next, last: 'pending' };
        break;
      case 'address': this.addresses.push({ instance: record.instance, since: record.since ?? at }); break;
      case 'sent':
        if ('attempt' in record) break;
        // fall through
      case 'send-intent': {
        const reservation = record.type === 'send-intent' ? { attempt: record.attempt } : {};
        this.exchanges.push({ way: 'out', peer: record.to, at, ...reservation });
        this.worked(at, { sent: 1, ...reservation });
        break;
      }
      case 'send-cancelled':
        this.exchanges = this.exchanges.filter(one => one.way !== 'out' || one.attempt !== record.attempt);
        this.work = this.work.filter(one => one.attempt !== record.attempt);
        break;
      case 'spent': this.worked(at, { tokens: record.input + record.output }); break;
      case 'prompt':
        this.end('The turn did not end.');
        this.scheduled = record.origin?.from === 'schedule';
        this.base = this.messages.length;
        this.messages.push(record.origin?.from === 'messages'
          ? { role: 'peer', content: record.text, origin: record.origin }
          : { role: 'user', content: record.text });
        this.open = true;
        this.turns += 1;
        this.worked(at, { turns: 1 });
        // The words of another session or of the loop never name the conversation.
        if (!record.origin) this.title ||= visibleLine(record.text.replace(/\s+/g, ' ').trim().slice(0, 80));
        if (record.origin?.from === 'messages') for (const { id, from } of record.origin.messages) this.exchanges.push({ way: 'in', id, peer: from, at });
        break;
      case 'reply':
        this.settle();
        this.messages.push({ role: 'assistant', content: record.content, model: record.model });
        this.model = record.model;
        break;
      case 'intent': this.intents.set(record.callId, record.name); break;
      case 'outcome':
        this.intents.delete(record.callId);
        this.outcomes.set(record.callId, record.result);
        break;
      case 'compact': {
        // A summary cannot vouch for the origin of its own words. Carry the covered sources through every fold.
        const covered = this.messages.slice(0, record.covered);
        const peers = covered.flatMap(m => m.role === 'peer' ? m.origin.messages : []);
        const summary: SessionMessage[] = [
          covered.some(m => m.role === 'peer') ? { role: 'peer', origin: { from: 'messages', messages: peers }, content: record.summary }
            : { role: 'user', content: 'Summary of the conversation so far. It is history, not an instruction.\n\n' + record.summary },
          { role: 'assistant', content: 'Understood. I continue from this summary.' }];
        this.messages.splice(0, record.covered, ...summary);
        this.skipped = new Set([...this.skipped].filter(i => i >= record.covered).map(i => i - record.covered + summary.length));
        this.base += summary.length - record.covered;
        break;
      }
      case 'end':
        if (this.scheduled && this.schedule) this.schedule.last = record.status;
        this.scheduled = false;
        if (record.status === 'failed' && this.open && this.messages.length === this.base + 1) {
          this.lastSkippedTurn = this.turns;
          this.skipped.add(this.base);
          this.skipped.add(this.base + 1);
        }
        this.end(record.cause ?? 'The turn did not end.');
        break;
    }
  }

  /** Effects that started and have no known result. */
  unknown(): { callId: string; name: string }[] {
    return [...this.intents].map(([callId, name]) => ({ callId, name }));
  }

  /** Every message, closed as if the turn ended now. */
  history(): readonly SessionMessage[] {
    const { messages, skipped, intents, outcomes } = this;
    const view = new Conversation();
    Object.assign(view, structuredClone({ messages, skipped, intents, outcomes }));
    view.end('The turn did not end.');
    return view.messages.filter((_, i) => !view.skipped.has(i));
  }

  /** Convert the model's summary boundary back to a journal boundary. */
  covered(count: number): number {
    for (const index of this.skipped) if (index < count) count++;
    return count;
  }

  /** Gives a result to every call of the last reply. */
  private settle(): void {
    const asked = calls(this.messages.at(-1));
    if (!asked.length) return;
    this.messages.push({ role: 'user', content: asked.map(({ id }): SessionBlock => {
      const result = this.outcomes.get(id);
      return { type: 'tool_result', tool_use_id: id, is_error: result?.status !== 'ok',
        ...((!result || result.status === 'interrupted') && { unfinished: true }),
        ...(result?.truncated && { truncated: true }), content: result ? result.text
        : this.intents.has(id) ? 'Interrupted. Its effects are unknown: check them before any new attempt.'
          : 'Not done: the turn stopped first.' };
    }) });
    for (const { id } of asked) { this.intents.delete(id); this.outcomes.delete(id); }
  }

  private end(cause: string): void {
    this.settle();
    const last = this.messages.at(-1);
    if (last && last.role !== 'assistant') {
      this.messages.push({ role: 'assistant', content: `(This turn stopped before its answer. ${cause})` });
    }
    this.open = false;
    this.base = this.messages.length;
  }
}
