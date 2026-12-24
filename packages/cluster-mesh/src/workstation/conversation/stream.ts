import type { SxWatch } from '../../trunk/index.js';
import type { ClaudeSession } from './claude-session.js';
import type { ClaudeTurns, TurnEvent } from './claude-turns.js';
import { readPage } from './snapshot.js';
import type { LiveReader, LiveTextFiles } from './live-files.js';
import { History } from './history.js';
import { Follower } from './follower.js';
import { READ_WINDOW_BYTES, sourceStop, type SourceStopped } from './transcript-file.js';
import { ShareUpdateInProgress } from './read-gate.js';
import type { Current } from './handoff.js';
import { ConversationJournal, type ConversationChannel } from './journal.js';

export type CloseReason = SourceStopped['reason'] | 'transcript-unavailable' | 'closed';

export interface StreamOptions {
  readonly liveText?: LiveTextFiles;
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
  #live?: LiveReader;
  #blocked: ClaudeTurns['liveStep'] = null;
  #conflicts = 0;
  #deliveredProducer?: string;
  #resync = false;
  #updating = false; // Only a scheduled poll can retry a contested share read.
  #handoffFailures = 0;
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
    if (this.#closed || channel.identity !== this.identity || this.#log.sid !== channel.sid) return false;
    // A gap can rotate the journal before the new snapshot reaches the page.
    // Match its last producer to keep the guard, without replaying the old text.
    const rereading = this.#conflicts > 0 && watch.producer === this.#deliveredProducer && watch.producer !== this.producer;
    if (!this.#log.attach(watch, resume && !rereading)) return false;
    if (!resume) {
      this.#blocked = null;
      this.#conflicts = 0;
    }
    this.#channel = channel;
    if (this.#session && this.#start) this.#history = new History(this.#session, this.#start, this.producer);
    return true;
  }

  grant(watch: SxWatch): void {
    if (this.#log.grant(watch) && !this.#misses && !this.#updating && this.#log.writable) {
      void this.tick().catch(() => undefined);
    }
  }

  #stopLive(): void {
    void this.#live?.close();
    this.#live = undefined;
  }

  #append(events: TurnEvent[], step: ClaudeTurns['liveStep']): void {
    try {
      this.#log.append(events);
    } catch {
      // The follower or preview has already advanced. Drain the old producer
      // and recover from the file, even if its gap cannot be appended either.
      this.#resync = true;
      try {
        this.#log.append([{ turnId: 'view:journal-gap', kind: 'status',
          data: { status: 'gap', metadata: { reason: 'journal-append-failed', liveBoundary: 0 } } }]);
      } catch { /* the producer change also resets the view */ }
      return;
    }
    if (!events.some(event => event.kind === 'status' && event.data.status === 'gap')) return;
    this.#resync = true;
    // A reread can still end at the original question. Never reopen the
    // dropped answer (including its retries) under the new producer.
    this.#blocked = step;
    if (++this.#conflicts >= 2) this.#stopLive();
  }

  async #sample(channel: ConversationChannel, caughtUp: boolean): Promise<void> {
    if (!this.options.liveText || !this.#session || this.#resync || this.#conflicts >= 2 ||
        !await this.#permitted(channel) || this.#channel !== channel) return;
    const live = this.#live ??= this.options.liveText.follow(this.#session.sessionId);
    await live.renew();
    if (!caughtUp || this.#log.pending || this.#channel !== channel) return;
    const update = await live.read();
    if (!update || this.#channel !== channel || !this.#turns ||
        (update.prompt === this.#blocked?.prompt && update.step === this.#blocked.step)) return;
    const step = this.#turns.liveStep;
    const events = this.#turns.preview(update, event => this.#log.fits(event));
    if (events.length) this.#append(events, step);
  }

  history(record: unknown): void {
    const channel = this.#channel;
    const history = this.#history;
    if (!channel || !history || this.#misses || this.#resync) return;
    if (history.request(record, channel) && !this.#updating) void this.tick().catch(() => undefined);
  }

  detach(): void {
    this.#channel = null;
    this.#history = null;
    this.#stopLive();
    if (this.#turns?.liveStep || this.#resync) {
      // Never park provisional text for replay. A reconnect reads the file.
      this.#log.restart();
      this.#turns = this.#follower = null;
      this.#start = undefined;
      this.#resync = false;
    }
  }

  close(reason: CloseReason = 'closed'): void {
    if (this.#closed) return;
    this.detach();
    this.#closed = true;
    this.#follower = null;
    this.#turns = null;
    this.options.onWithdrawn(reason);
  }

  async #permitted(channel: ConversationChannel, handoff?: () => Promise<boolean>): Promise<boolean> {
    if (this.#channel !== channel || this.#updating) return false;
    let allowed = false;
    try {
      allowed = await (handoff ? handoff() : channel.allowed());
      if (handoff && allowed) this.#handoffFailures = 0;
    } catch (error) {
      if (this.#channel !== channel) return false;
      if (error instanceof ShareUpdateInProgress || handoff) {
        this.#updating = true;
        if (!(error instanceof ShareUpdateInProgress) && ++this.#handoffFailures > READ_RETRIES) {
          this.close('transcript-unavailable');
        }
        return false;
      }
    }
    if (this.#channel !== channel) return false;
    if (!allowed) this.close('access-refused');
    return allowed;
  }

  async #handoff(channel: ConversationChannel, send: (current: Current) => boolean): Promise<boolean> {
    return this.#permitted(channel, async () => {
      let sent: boolean | undefined;
      try {
        await channel.handoff(current => {
          sent = this.#channel === channel && current() && send(current);
        });
      } catch (error) {
        // Pin setup failed without a decision. Cleanup failure after dispatch
        // cannot undo a send or turn a refusal into a retry.
        if (sent === undefined) throw error;
      }
      return sent === true;
    });
  }

  async #drain(channel: ConversationChannel): Promise<void> {
    while (this.#log.writable && this.#channel === channel) {
      if (!await this.#handoff(channel, current => {
        const producer = this.producer;
        if (!this.#log.send(channel, current)) return false;
        this.#deliveredProducer = producer;
        return true;
      })) return;
    }
  }

  async #miss(channel: ConversationChannel, error?: unknown): Promise<void> {
    if (this.#channel !== channel) return;
    const stop = sourceStop(error);
    if (stop) return this.close(stop.reason);
    this.#stopLive();
    // Only the normal poll timer retries. Grants cannot use the retry budget.
    if (this.#misses < READ_RETRIES) { this.#misses++; return; }
    if (this.#turns && !this.#log.pending) {
      if (!await this.#permitted(channel)) return;
      // A busy handoff must leave no stale gap if the source recovers next poll.
      const gap: TurnEvent = { turnId: 'view:transcript-gap', kind: 'status',
        data: { status: 'gap', metadata: { reason: 'transcript-unavailable', liveBoundary: 0 } } };
      if (this.#log.fits(gap) && !await this.#handoff(channel, current => {
        this.#log.append([gap]);
        return this.#log.send(channel, current);
      })) return;
    }
    this.close('transcript-unavailable');
  }

  async tick(): Promise<void> {
    const channel = this.#channel;
    if (this.#running || !channel) return;
    this.#running = true;
    this.#updating = false;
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
      // Pin the file as soon as it appears, even if this watch started before it existed.
      if (!prior?.transcript) this.#session = next;
      const replaced = prior?.transcript && prior.transcript.ino !== next.transcript.ino;
      if (!this.#turns || replaced || (this.#resync && !this.#log.pending)) {
        let page;
        try { page = await readPage(next.transcript, next.sessionId, undefined, undefined, undefined, next.cwd); }
        catch (error) { return await this.#miss(channel, error); }
        if (this.#channel !== channel) return;
        if (!page?.verified) {
          // Complete startup rows may carry no session identity. Keep only the
          // size between bounded reads. A stalled fragment still costs a retry.
          if (!this.#turns && !replaced && page && !page.skipFragment &&
              (page.boundary === page.fileBytes || page.fileBytes > this.#openingBytes)) {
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
        if (replaced) this.#stopLive();
        this.#start = { before: page.before, prefix: page.prefix };
        this.#history = new History(next, this.#start, this.producer);
        this.#log.capabilities(page.events.length, page.partial);
        this.#log.append(page.events);
        this.#turns = page.turns;
        this.#follower = new Follower(next.transcript, page.boundary, page.skipFragment);
        this.#lastLineAt = this.options.now();
      }
      let caughtUp = false;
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
        if (this.#closed || !this.#turns || !this.#follower) return;
        if (!result.lines.length && held && held === this.#follower.fragmentBytes) return await this.#miss(channel);
        caughtUp = result.atEnd && !this.#follower.fragmentBytes;
        // A detach during I/O must not lose lines already consumed by the follower.
        for (const line of result.lines) {
          const step = this.#turns.liveStep;
          this.#append(this.#turns.read(line), step);
          if (this.#resync) break;
        }
        if (result.lines.length || this.#follower.fragmentBytes) this.#lastLineAt = this.options.now();
        else if (this.#turns.endingSoon && this.options.now() - this.#lastLineAt >= 1_500) {
          const step = this.#turns.liveStep;
          this.#append(this.#turns.end(), step);
        }
      }
      this.#misses = 0;
      await this.#sample(channel, caughtUp);
      await this.#drain(channel);
      const history = this.#history;
      if (history && !this.#resync && this.#channel === channel) {
        await history.drain(channel,
          async () => await this.#permitted(channel) && this.#history === history && !this.#misses && !this.#resync,
          record => this.#handoff(channel, current => channel.send(record, current) > 0));
      }
    } finally { this.#running = false; }
  }
}
