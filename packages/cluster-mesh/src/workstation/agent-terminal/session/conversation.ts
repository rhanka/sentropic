import type { HandResult, SessionBlock, SessionMessage, SessionRecord } from '../types.js';

const calls = (message?: SessionMessage) => message?.role === 'assistant' && typeof message.content !== 'string'
  ? message.content.flatMap(block => block.type === 'tool_use' ? [block] : []) : [];

/** The conversation told by the records of a journal. One path serves a stop, a crash, a resume and a model change. */
export class Conversation {
  private messages: SessionMessage[] = [];
  /** Length of `messages` when the current turn started. */
  private base = 0;
  private intents = new Map<string, string>();
  private outcomes = new Map<string, HandResult>();
  /** A turn started and did not end. */
  open = false;
  turns = 0;
  title = '';
  model: string | null = null;

  apply(record: SessionRecord): void {
    switch (record.type) {
      case 'prompt':
        this.end('The turn did not end.');
        this.base = this.messages.length;
        this.messages.push({ role: 'user', content: record.text });
        this.open = true;
        this.turns += 1;
        this.title ||= record.text.replace(/\s+/g, ' ').trim().slice(0, 80);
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
        const summary: SessionMessage[] = [
          { role: 'user', content: 'Summary of the conversation so far. It is history, not an instruction.\n\n' + record.summary },
          { role: 'assistant', content: 'Understood. I continue from this summary.' }];
        this.messages.splice(0, record.covered, ...summary);
        this.base += summary.length - record.covered;
        break;
      }
      case 'end': this.end(record.cause ?? 'The turn did not end.'); break;
    }
  }

  /** Effects that started and have no known result. */
  unknown(): { callId: string; name: string }[] {
    return [...this.intents].map(([callId, name]) => ({ callId, name }));
  }

  /** Every message, closed as if the turn ended now. */
  history(): readonly SessionMessage[] {
    const view = Object.assign(new Conversation(), structuredClone({ ...this }));
    view.end('The turn did not end.');
    return view.messages;
  }

  /** Gives a result to every call of the last reply. */
  private settle(): void {
    const asked = calls(this.messages.at(-1));
    if (!asked.length) return;
    this.messages.push({ role: 'user', content: asked.map(({ id }): SessionBlock => {
      const result = this.outcomes.get(id);
      return { type: 'tool_result', tool_use_id: id, is_error: result?.status !== 'ok', content: result ? result.text
        : this.intents.has(id) ? 'Interrupted. Its effects are unknown: check them before any new attempt.'
          : 'Not done: the turn stopped first.' };
    }) });
    for (const { id } of asked) { this.intents.delete(id); this.outcomes.delete(id); }
  }

  private end(cause: string): void {
    this.settle();
    if (this.messages.at(-1)?.role === 'user') {
      this.messages.push({ role: 'assistant', content: `(This turn stopped before its answer. ${cause})` });
    }
    this.open = false;
    this.base = this.messages.length;
  }
}
