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
  readonly findSession: (pid: number, prior: ClaudeSession | null) => Promise<ClaudeSession | null>;
  readonly now: () => number;
  readonly onWithdrawn: (reason: CloseReason) => void;
}

const READ_RETRIES = 3;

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
  #misses = 0;
  #openingBytes = 0;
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
    if (this.#log.grant(watch) && !this.#misses && this.#log.writable) void this.tick().catch(() => undefined);
  }

  display(update: DisplayText): void {
    const session = this.#session;
    if (this.#resync || this.#misses || !this.#channel || !session?.transcript || update.session_id !== session.sessionId ||
        update.transcript_path !== session.transcript.path || update.cwd !== session.cwd || !this.#turns) return;
    // At most one cumulative sample awaits credit. The transcript is authoritative.
    this.#display = update;
    void this.tick().catch(() => undefined);
  }

  history(record: unknown): void {
    const channel = this.#channel;
    const history = this.#history;
    if (!channel || !history || this.#misses || this.#resync) return;
    void history.request(record, channel, async () =>
      await this.#permitted(channel) && this.#history === history && !this.#misses && !this.#resync
    ).catch(() => undefined);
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

  async #miss(channel: ConversationChannel, error?: unknown): Promise<void> {
    if (this.#channel !== channel) return;
    const stop = sourceStop(error);
    if (stop) return this.close(stop.reason);
    this.#display = null;
    // Only the normal poll timer retries. Neither a grant nor a burst of
    // display samples can run down the budget or deliver queued records.
    if (++this.#misses <= READ_RETRIES) return;
    try {
      // Never announce an unverified source, bypass credit or flush stale text.
      if (this.#turns && !this.#log.pending && await this.#permitted(channel)) {
        this.#log.append([{ turnId: 'view:transcript-gap', kind: 'status',
          data: { status: 'gap', metadata: { reason: 'transcript-unavailable', liveBoundary: 0 } } }]);
        await this.#drain(channel);
      }
    } finally { this.close('transcript-unavailable'); }
  }

  async tick(): Promise<void> {
    const channel = this.#channel;
    if (this.#running || !channel) return;
    this.#running = true;
    try {
      if (!await this.#permitted(channel)) return;
      const prior = this.#session;
      let next: ClaudeSession | null;
      try { next = await this.options.findSession(channel.pid, prior); }
      catch (error) { return await this.#miss(channel, error); }
      if (this.#channel !== channel) return;
      if (!next) return await this.#miss(channel);
      if (next.status === 'ended' || next.status === 'exited') return this.close('session-ended');
      if (prior && (prior.sessionId !== next.sessionId || prior.pid !== next.pid ||
          prior.procStart !== next.procStart || prior.cwd !== next.cwd ||
          (prior.transcript && next.transcript && (prior.transcript.path !== next.transcript.path ||
            prior.transcript.dev !== next.transcript.dev)))) return this.close('identity-changed');
      if (!next.transcript) {
        if (prior?.transcript) return await this.#miss(channel);
        this.#session = next; // A new session may wait indefinitely for its first prompt.
        this.#misses = 0;
        return;
      }
      if (!await this.#permitted(channel)) return;
      this.#session ??= next;
      const replaced = prior?.transcript && prior.transcript.ino !== next.transcript.ino;
      if (!this.#turns || replaced || (this.#resync && !this.#log.pending)) {
        let page;
        try { page = await readPage(next.transcript, next.sessionId, undefined, undefined, undefined, next.cwd); }
        catch (error) { return await this.#miss(channel, error); }
        if (this.#channel !== channel) return;
        if (!page?.verified) {
          if (!this.#turns && page?.boundary === 0 && (!page.fileBytes || page.fileBytes > this.#openingBytes)) {
            this.#openingBytes = page.fileBytes;
            this.#misses = 0;
            return;
          }
          return await this.#miss(channel);
        }
        // A replacement must qualify on its own. Never reuse the old file's
        // partial line, preview, pending events or history offsets.
        if (this.#turns) this.#log.restart();
        this.#session = next;
        this.#resync = false;
        this.#display = null;
        this.#start = { before: page.before, prefix: page.prefix };
        this.#history = new History(next, this.#start, this.producer);
        this.#log.capabilities(page.events.length, page.partial);
        this.#log.append(page.events);
        this.#turns = page.turns;
        this.#follower = new Follower(next.transcript, page.boundary, page.skipFragment);
        this.#lastLineAt = this.options.now();
      }
      if (!this.#log.pending && this.#follower) {
        const held = this.#follower.fragmentBytes;
        let result;
        try { result = await this.#follower.poll(READ_WINDOW_BYTES, 32); }
        catch (error) {
          this.#resync = true;
          return await this.#miss(channel, error);
        }
        if (result.state !== 'ok') {
          if (result.state === 'cut') this.#resync = true;
          return await this.#miss(channel);
        }
        if (this.#closed) return;
        if (!result.lines.length && held && held === this.#follower.fragmentBytes) return await this.#miss(channel);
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
        if (result.lines.length || this.#follower.fragmentBytes) this.#lastLineAt = this.options.now();
        else if (this.#turns.endingSoon && this.options.now() - this.#lastLineAt >= 1_500) {
          this.#log.append(this.#turns.end());
        }
      }
      this.#misses = 0;
      if (!this.#resync && this.#display && !this.#log.pending && this.#channel === channel) {
        const update = this.#display;
        this.#display = null;
        this.#log.append(this.#turns.preview(update.message_id, update.text));
      }
      await this.#drain(channel);
    } finally { this.#running = false; }
  }
}
