import type { SxWatch } from '../../trunk/index.js';
import type { ClaudeSession } from './claude-session.js';
import type { ClaudeTurns } from './claude-turns.js';
import { readPage } from './snapshot.js';
import type { DisplayText } from './display.js';
import { History } from './history.js';
import { Follower } from './follower.js';
import { READ_WINDOW_BYTES, sourceStop, type SourceStopped } from './transcript-file.js';
import { ShareUpdateInProgress } from './read-gate.js';
import { ConversationJournal, type ConversationChannel } from './journal.js';

export type CloseReason = SourceStopped['reason'] | 'transcript-unavailable' | 'closed';

export interface StreamOptions {
  readonly findSession: (pid: number) => Promise<ClaudeSession | null>;
  readonly now: () => number;
  readonly onWithdrawn: (reason: CloseReason) => void;
}

/** One reader per mapping. Read at most one batch ahead of site credit. */
export class ConversationStream {
  readonly #log: ConversationJournal;
  #channel: ConversationChannel | null = null;
  #session: ClaudeSession | null = null;
  #turns: ClaudeTurns | null = null;
  #follower: Follower | null = null;
  #history: History | null = null;
  #start?: { before: number; prefix?: number };
  #display: DisplayText | null = null;
  #resync = false;
  #lastLineAt = 0;
  #running = false;
  #closed = false;

  constructor(readonly identity: string, sid: string, readonly options: StreamOptions) {
    this.#log = new ConversationJournal(sid);
  }

  get producer() { return this.#log.producer; }

  attach(channel: ConversationChannel, watch: SxWatch, resume: boolean): boolean {
    if (this.#closed || channel.identity !== this.identity || this.#log.sid !== channel.sid ||
        !this.#log.attach(watch, resume)) return false;
    this.#channel = channel;
    if (this.#session && this.#start) this.#history = new History(this.#session, this.#start, this.producer);
    return true;
  }

  grant(watch: SxWatch): void {
    if (this.#log.grant(watch) && this.#log.writable) void this.tick().catch(() => undefined);
  }

  display(update: DisplayText): void {
    const session = this.#session;
    if (this.#resync || !this.#channel || !session?.transcript || update.session_id !== session.sessionId ||
        update.transcript_path !== session.transcript.path || update.cwd !== session.cwd || !this.#turns) return;
    // At most one cumulative sample awaits credit. The transcript is authoritative.
    this.#display = update;
    void this.tick().catch(() => undefined);
  }

  history(record: unknown): void {
    const channel = this.#channel;
    if (!channel || !this.#history) return;
    void this.#history.request(record, channel, () => this.#permitted(channel)).catch(() => undefined);
  }

  detach(): void {
    this.#channel = null;
    this.#history = null;
    this.#display = null;
  }

  close(reason: CloseReason = 'closed'): void {
    if (this.#closed) return;
    this.detach();
    this.#closed = true;
    this.#follower = null;
    this.#turns = null;
    this.options.onWithdrawn(reason);
  }

  async #permitted(channel: ConversationChannel): Promise<boolean> {
    if (this.#channel !== channel) return false;
    let allowed = false;
    try { allowed = await channel.allowed(); }
    catch (error) { if (error instanceof ShareUpdateInProgress) return false; }
    if (this.#channel !== channel) return false;
    if (!allowed) this.close('access-refused');
    return allowed;
  }

  async #drain(channel: ConversationChannel): Promise<void> {
    while (this.#log.writable && this.#channel === channel) {
      let sent = false;
      try {
        await channel.handoff(current => {
          if (this.#channel === channel && current()) sent = this.#log.send(channel, current);
        });
      } catch (error) {
        if (error instanceof ShareUpdateInProgress) return;
      }
      if (!sent && this.#channel === channel) return this.close('access-refused');
    }
  }

  async tick(): Promise<void> {
    const channel = this.#channel;
    if (this.#running || !channel) return;
    this.#running = true;
    try {
      if (!await this.#permitted(channel)) return;
      const next = await this.options.findSession(channel.pid);
      if (this.#channel !== channel) return;
      // A different process, file or conversation cannot inherit this producer.
      const prior = this.#session;
      if (prior && (!next || prior.sessionId !== next.sessionId || prior.pid !== next.pid ||
          prior.procStart !== next.procStart || prior.cwd !== next.cwd ||
          (prior.transcript && (prior.transcript.ino !== next.transcript?.ino ||
            prior.transcript.dev !== next.transcript.dev)))) return this.close();
      if (!next) return;
      this.#session = next;
      if (!next.transcript || !await this.#permitted(channel)) return;
      if (this.#resync && !this.#log.pending) {
        this.#log.restart();
        this.#resync = false;
        this.#turns = this.#history = this.#display = null;
        this.#start = undefined;
      }
      if (!this.#turns) {
        const page = await readPage(next.transcript, next.sessionId, undefined, undefined, undefined, next.cwd);
        if (!page?.verified || this.#channel !== channel) return;
        this.#start = { before: page.before, prefix: page.prefix };
        this.#history = new History(next, this.#start, this.producer);
        this.#log.capabilities(page.events.length, page.partial);
        this.#log.append(page.events);
        this.#turns = page.turns;
        this.#follower = new Follower(next.transcript, page.boundary, page.skipFragment);
        this.#lastLineAt = this.options.now();
      }
      if (!this.#log.pending && this.#follower) {
        const result = await this.#follower.poll(READ_WINDOW_BYTES, 32);
        if (result.state === 'lost') return this.close();
        if (this.#closed) return;
        // A detach during I/O must not lose lines already consumed by the follower.
        for (const line of result.lines) {
          const events = this.#turns.read(line);
          try {
            this.#log.append(events);
          } catch {
            // poll already consumed the entire batch. Deliver the gap under
            // the old producer, then recover from the authoritative snapshot.
            this.#resync = true;
            try {
              this.#log.append([{ turnId: 'view:journal-gap', kind: 'status',
                data: { status: 'gap', metadata: { reason: 'journal-append-failed', liveBoundary: 0 } } }]);
            } catch {
              // Drain what was queued. A fresh producer also resets the view
              // when the old journal could not even record its own gap.
            }
            break;
          }
          if (events.some(event => event.kind === 'status' && event.data.status === 'gap')) {
            this.#resync = true;
            break;
          }
        }
        if (result.lines.length) this.#lastLineAt = this.options.now();
        else if (this.#turns.endingSoon && this.options.now() - this.#lastLineAt >= 1_500) {
          this.#log.append(this.#turns.end());
        }
      }
      if (!this.#resync && this.#display && !this.#log.pending && this.#channel === channel) {
        const update = this.#display;
        this.#display = null;
        this.#log.append(this.#turns.preview(update.message_id, update.text));
      }
      await this.#drain(channel);
    } finally { this.#running = false; }
  }
}
