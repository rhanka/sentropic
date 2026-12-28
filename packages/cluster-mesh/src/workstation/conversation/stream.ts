import { randomUUID } from 'node:crypto';
import type { ClaudeInbound, SxPermission, SxWatch } from '../../trunk/index.js';
import { ClaudeChange } from './claude-change.js';
import { deliver } from './answers.js';
import { ClaudeMetadataUnreadable, claudeSource, sameClaudeSource, type ClaudeSession } from './claude-session.js';
import type { ClaudeTurns, TurnEvent } from './claude-turns.js';
import type { TranscriptPage } from './snapshot.js';
import type { LiveReader, LiveTextFiles } from './live-files.js';
import { History, PageHistory } from './history.js';
import type { Follower } from './follower.js';
import { READ_WINDOW_BYTES, sourceStop, type SourceStopped } from './transcript-file.js';
import { ShareUpdateInProgress } from './read-gate.js';
import type { CaptureSource, Current } from './handoff.js';
import { ConversationJournal, type ConversationChannel } from './journal.js';
import { START_SKEW_MS, waiting, WaitNotices } from './wait-notices.js';
import { AdapterProjection, screenedEvent } from './wire-screen.js';
import { createClaudeAdapter, type ClaudeAdapter } from './adapters/claude/index.js';
import { createRegistry, isClaudeAdapter, probeRoot, type readRoot } from './adapters/registry.js';
import type { Adapter, Binding, Caps, Cli, Page, Source } from './adapters/contract.js';

export type CloseReason = SourceStopped['reason'] | 'transcript-unavailable' | 'closed';

export interface StreamOptions {
  readonly claudeEnv?: NodeJS.ProcessEnv;
  readonly invalidateClaudeSiblings?: () => void;
  readonly liveText?: LiveTextFiles;
  readonly sendWaitNotices?: boolean;
  /** Fixed with the identity, which includes the share revision. */
  readonly answers?: boolean;
  readonly findSession?: (pid: number, prior: ClaudeSession | null) => Promise<ClaudeSession | null>;
  readonly adapterFor?: (cli: Cli | null) => Promise<Adapter | null>;
  readonly cliHost?: Cli | null;
  readonly installed?: (binding: Binding) => boolean;
  readonly inspectRoot?: typeof readRoot;
  readonly now: () => number;
  readonly onWithdrawn: (reason: CloseReason) => void;
}

const READ_RETRIES = 3;
const MAX_SLOW_PAGE_READS = 20; // About five seconds at 250 ms per poll, including the usual retries.

/** One reader per mapping. Read at most one batch ahead of site credit. */
export class ConversationStream {
  readonly #log: ConversationJournal;
  readonly #notices?: WaitNotices;
  readonly #adapter: Promise<Adapter | null>;
  readonly #adapterFeed: AdapterFeed;
  readonly #host: Cli | null;
  #adapterRead?: Promise<void>;
  #retiring?: Promise<void>;
  #channel: ConversationChannel | null = null;
  #session: ClaudeSession | null = null;
  #turns: ClaudeTurns | null = null;
  #follower: Follower | null = null;
  #history: History | null = null;
  #start?: Pick<TranscriptPage, 'before' | 'prefix'>;
  #live?: LiveReader;
  #blocked: ClaudeTurns['liveStep'] = null;
  #conflicts = 0;
  #deliveredProducer?: string;
  #resync = false;
  #updating = false; // Only a scheduled poll can retry a contested share read.
  #handoffFailures = 0;
  #metadataMisses = 0;
  #misses = 0;
  #slowPage?: { ino: number; reads: number };
  #readAfterSnapshot = false;
  #openingBytes = 0;
  #lastLineAt = 0;
  #running = false;
  #closed = false;
  #answer?: { requestId: string; controller: AbortController; done: ReturnType<typeof deliver> };
  #claudeOptIn = false;
  #claude?: ClaudeChange;
  #caughtUp = false;
  readonly #receipts: TurnEvent[] = [];
  readonly #reservedReceipts: TurnEvent[] = [];

  constructor(readonly identity: string, sid: string, readonly options: StreamOptions) {
    this.#host = options.cliHost === undefined && options.findSession ? 'claude' : options.cliHost ?? null;
    this.#adapter = (options.adapterFor ?? createRegistry(options.findSession && createClaudeAdapter(options.findSession)))(this.#host)
      .catch(() => null);
    const canAnswer = () => this.#host === 'claude' && !!options.sendWaitNotices && !!options.answers &&
      options.liveText?.answersEnabled() === true;
    this.#log = new ConversationJournal(sid, canAnswer);
    this.#adapterFeed = new AdapterFeed(this.#log, options.now, options.installed ?? (() => false), options.inspectRoot);
    if (this.#host === 'claude' && options.sendWaitNotices) this.#notices = new WaitNotices(canAnswer);
  }

  get producer() { return this.#log.producer; }
  get sid() { return this.#log.sid; }

  attach(channel: ConversationChannel, watch: SxWatch, resume: boolean): boolean {
    if (this.#closed || channel.identity !== this.identity || this.#log.sid !== channel.sid ||
        (channel.cliHost !== undefined && channel.cliHost !== this.#host)) return false;
    // A gap can rotate the journal before the new snapshot reaches the page.
    // Match its last producer to keep the guard, without replaying the old text.
    const rereading = (this.#conflicts > 0 || this.#host !== 'claude') &&
      watch.producer === this.#deliveredProducer && watch.producer !== this.producer;
    if (!this.#log.attach(watch, resume && !rereading)) return false;
    if (!resume) {
      this.#blocked = null;
      this.#conflicts = 0;
    }
    this.#channel = channel;
    this.#resetSlowPage();
    if (this.#session && this.#start) this.#history = new History(this.#session, this.#start, this.producer);
    return true;
  }

  grant(watch: SxWatch): void {
    if (this.#log.grant(watch) && !this.#misses && !this.#updating && (this.#log.writable || this.#openingReady)) {
      void this.tick().catch(() => undefined);
    }
  }

  get #openingReady() { return this.#readAfterSnapshot && !!this.#live && this.#log.canSample; }

  #stopLive(): void {
    void this.#live?.close();
    this.#live = undefined;
  }

  #append(events: TurnEvent[], step: ClaudeTurns['liveStep']): void {
    try {
      this.#log.append(this.#notices?.before(events) ?? events);
    } catch {
      // The follower or preview has already advanced. Drain the old producer
      // and recover from the file, even if its gap cannot be appended either.
      this.#resync = true;
      try {
        this.#log.append([screenedEvent('view:journal-gap', 'status',
          { status: 'gap', metadata: { reason: 'journal-append-failed', liveBoundary: 0 } })]);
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

  async #sample(channel: ConversationChannel, caughtUp: boolean): Promise<boolean | undefined> {
    if (!this.options.liveText || !this.#session || this.#resync || this.#conflicts >= 2 ||
        !await this.#permitted(channel) || this.#channel !== channel) return;
    const live = this.#live ??= this.options.liveText.follow(claudeSource(this.#session), this.identity, !!this.#notices);
    await live.renew();
    if (!caughtUp || !this.#log.needsSource || !await this.#permitted(channel)) return;
    const update = await live.read();
    if (!update || this.#channel !== channel || !this.#turns ||
        (update.prompt === this.#blocked?.prompt && update.step === this.#blocked.step)) return;
    const step = this.#turns.liveStep;
    const events = this.#turns.preview(update, event => this.#log.fits(event));
    if (events.length) this.#append(events, step);
    // The final rename can follow .ask. Bound the wait for an old or failed
    // text writer by the same two readings as missing permission details.
    return this.#turns.moreText || (!update.end && this.#notices?.settling && update.prompt === this.#turns.promptId);
  }

  history(record: unknown): void {
    const channel = this.#channel;
    if (channel && this.#adapterFeed.requestHistory(record, channel) && !this.#updating) {
      void this.tick().catch(() => undefined);
      return;
    }
    const history = this.#history;
    if (!channel || !history || this.#misses || this.#resync) return;
    if (history.request(record, channel) && !this.#updating) void this.tick().catch(() => undefined);
  }

  async answer(record: SxPermission): Promise<void> {
    const channel = this.#channel;
    if (!channel || record.sid !== channel.sid || record.ch !== channel.ch || channel.claudeChange?.busy()) return;
    const adapter = await this.#adapter;
    if (this.#channel !== channel || !isClaudeAdapter(adapter) || channel.claudeChange?.busy()) return;
    const { requestId } = record;
    // The next request can be visible before we see the previous file taken.
    while (this.#answer && this.#answer.requestId !== requestId) {
      const prior = this.#answer;
      await prior.done;
      if (prior.controller.signal.aborted || this.#channel !== channel || channel.claudeChange?.busy()) return;
    }
    const turnId = 'view:' + randomUUID();
    let reserved = false;
    let outcome;
    if (this.#metadataMisses) outcome = { disposition: 'refused' as const, reason: 'not-taken' };
    else if (this.#answer) outcome = { disposition: 'refused' as const, reason: 'already-answered' };
    else {
      const controller = new AbortController();
      const done = deliver(record, channel, controller.signal, this.#live, this.#notices, this.#session,
        adapter.lookup, this.options.now, () => reserved = !this.#metadataMisses && this.#log.reserve(turnId, requestId))
        .catch(error => {
          if (!(error instanceof ClaudeMetadataUnreadable)) return { disposition: 'refused' as const, reason: 'stale-request' };
          if (this.#channel === channel) this.#pauseMetadata();
          return { disposition: 'refused' as const, reason: 'not-taken' };
        });
      this.#answer = { requestId, controller, done };
      outcome = await done;
      if (controller.signal.aborted || this.#channel !== channel) return;
      this.#answer = undefined;
    }
    (reserved ? this.#reservedReceipts : this.#receipts).push(screenedEvent(turnId, 'status',
      { status: 'delivery', metadata: { requestId, ...outcome } }));
    if (!this.#metadataMisses) await this.tick();
  }

  detach(): void {
    this.#retireClaude();
    this.#answer?.controller.abort();
    this.#answer = undefined;
    this.#receipts.length = 0;
    this.#reservedReceipts.length = 0;
    this.#log.cancelReservations();
    this.#channel = null;
    if (this.#host !== 'claude') this.#retiring = this.#adapterFeed.reset();
    this.#history = null;
    this.#stopLive();
    const length = this.#turns?.parkPreview(slice => this.#log.restorePreview(slice));
    if (this.#resync || this.#notices?.volatile || (length && !this.#log.parkPreview(length))) {
      // A resume cursor can precede even a resolved notice. Read the file.
      this.#log.restart();
      this.#turns = this.#follower = null;
      this.#start = undefined;
      this.#resync = false;
    }
    this.#notices?.restart(); // also forget an offer that never received credit
  }

  #retireClaude() {
    this.#claudeOptIn = this.#caughtUp = false;
    this.#claude = undefined;
  }

  invalidateClaude() { this.#claude?.invalidate(); }

  async claude(record: ClaudeInbound, allowed: boolean) {
    const channel = this.#channel;
    if (!channel || record.sid !== this.sid || record.ch !== channel.ch) return;
    const reason = this.#host !== 'claude' ? 'tool' : !channel.claudeChange ? 'no-guard' : null;
    if (reason) {
      await this.#handoff(channel, current => channel.send({
        t: 'x-sx-claude', sid: channel.sid, ch: channel.ch,
        ...(record.kind === 'query' ? { kind: 'state', value: {
          availability: 'unavailable', reason, revision: null, expiresAtMs: null,
          current: { model: null, level: null }, choices: [],
        } } : { kind: 'result', receipt: { orderId: record.orderId, disposition: 'refused', reason } }),
      }, current) > 0);
      return;
    }
    try {
      if (record.kind === 'query') {
        this.#claudeOptIn = true;
        if (this.#updating) return;
        if (this.#claude) await this.#claude.query(true);
        else if (!this.#running) await this.tick();
      } else if (!this.#updating) await this.#claude?.run(record, allowed);
    } catch (error) {
      if (!(error instanceof ClaudeMetadataUnreadable)) throw error;
      if (this.#channel === channel) this.#pauseMetadata();
    }
  }

  async #updateClaude(channel: ConversationChannel, session: ClaudeSession, adapter: ClaudeAdapter) {
    const port = channel.claudeChange;
    if (!this.#claudeOptIn || !port || !this.#caughtUp || !this.#start || this.#log.pending ||
        this.#deliveredProducer !== this.producer) return;
    if (!this.#claude) {
      const producer = this.producer;
      const revision = this.#log.revision;
      const binding: ClaudeChange = new ClaudeChange({
        id: JSON.stringify([channel.identity, producer, revision, session.pid, session.procStart, session.sessionId]),
        source: session, revision, root: channel.root ?? null, env: this.options.claudeEnv ?? {}, port,
        current: () => this.#channel === channel && this.#claude === binding && this.producer === producer &&
          this.#log.revision === revision && !!this.#session && sameClaudeSource(session, this.#session) &&
          !this.#closed && !this.#resync && !this.#misses && !this.#updating,
        check: async cleanup => {
          if (!await this.#permitted(channel, claudeSource(session))) return 'denied';
          if (this.#notices?.blocked || this.#answer) return 'card';
          if (!cleanup && ((!this.#caughtUp && !binding.active) || this.#turns?.turnId || this.#turns?.hasOpenTool ||
              this.#reservedReceipts.length || this.#receipts.length ||
              this.#log.pending || this.#log.reserved)) return 'busy';
          return null;
        },
        lookup: () => adapter.lookup(channel.pid, session),
        send: frame => this.#handoff(channel, current => binding.binding.current() && channel.send({
          t: 'x-sx-claude', sid: channel.sid, ch: channel.ch, ...frame,
        }, current) > 0),
        invalidateSiblings: () => this.options.invalidateClaudeSiblings?.(),
      });
      this.#claude = binding;
    }
    await this.#claude.query();
  }

  close(reason: CloseReason = 'closed'): void {
    if (this.#closed) return;
    this.detach();
    this.#closed = true;
    this.#follower = null;
    this.#turns = null;
    this.options.onWithdrawn(reason);
  }

  async settled(): Promise<void> {
    await Promise.allSettled([this.#retiring, this.#adapterRead]);
  }

  // Journal and history rotate with the reader. A fresh lookup can validate
  // that reader, but must never supply a substitute identity for queued bytes.
  get #source(): CaptureSource | null {
    return this.#session ? claudeSource(this.#session) : this.#adapterFeed.source;
  }

  async #permitted(channel: ConversationChannel, source = this.#source, handoff?: () => Promise<boolean>): Promise<boolean> {
    if (this.#channel !== channel || this.#updating) return false;
    let allowed = false;
    try {
      allowed = await (handoff ? handoff() : channel.allowed(source));
      if (handoff && allowed) this.#handoffFailures = 0;
    } catch (error) {
      if (this.#channel !== channel) return false;
      if (error instanceof ClaudeMetadataUnreadable) {
        this.#pauseMetadata();
        return false;
      }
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
    return allowed && !this.#updating;
  }

  async #handoff(channel: ConversationChannel, send: (current: Current) => boolean): Promise<boolean> {
    const source = this.#source;
    return this.#permitted(channel, source, async () => {
      let sent: boolean | undefined;
      try {
        await channel.handoff(current => {
          sent = this.#channel === channel && current() && (this.#updating || send(current));
        }, source);
      } catch (error) {
        // Pin setup failed without a decision. Cleanup failure after dispatch
        // cannot undo a send or turn a refusal into a retry.
        if (sent === undefined) throw error;
      }
      return sent === true;
    });
  }

  async #drain(channel: ConversationChannel, withdrawalsOnly = false): Promise<void> {
    while (this.#log.writable && this.#channel === channel && (!withdrawalsOnly || this.#log.withdrawing)) {
      if (!await this.#handoff(channel, current => {
        const producer = this.producer;
        if (!this.#log.send(channel, current)) return false;
        this.#deliveredProducer = producer;
        return true;
      })) return;
    }
  }

  #resetSlowPage(): void {
    if (this.#slowPage) this.#misses = 0;
    this.#slowPage = undefined;
  }

  #pauseMetadata(): void {
    if (this.#updating) return;
    this.#updating = true;
    if (++this.#metadataMisses > READ_RETRIES) this.close('transcript-unavailable');
  }

  async #miss(channel: ConversationChannel, error?: unknown): Promise<void> {
    if (this.#channel !== channel) return;
    if (error instanceof ClaudeMetadataUnreadable) return this.#pauseMetadata();
    this.#retireClaude();
    const stop = sourceStop(error);
    if (stop) return this.close(stop.reason);
    this.#stopLive();
    if (this.#notices) {
      const end = this.#notices.end();
      if (end.length) this.#append(end, null);
      if (this.#log.withdrawing && await this.#permitted(channel)) await this.#drain(channel, true);
      if (this.#channel !== channel || this.#updating) return;
    }
    // Only the normal poll timer retries. Grants cannot use the retry budget.
    if (this.#misses < READ_RETRIES) { this.#misses++; return; }
    if (this.#turns && !this.#log.pending) {
      if (!await this.#permitted(channel)) return;
      // A busy handoff must leave no stale gap if the source recovers next poll.
      const gap = screenedEvent('view:transcript-gap', 'status',
        { status: 'gap', metadata: { reason: 'transcript-unavailable', liveBoundary: 0 } });
      if (this.#log.fits(gap) && !await this.#handoff(channel, current =>
        !this.#log.fits(gap) || this.#log.send(channel, current, gap))) return;
    }
    this.close('transcript-unavailable');
  }

  #sameSession(prior: ClaudeSession | null, next: ClaudeSession): boolean {
    if (next.status === 'ended' || next.status === 'exited') this.close('session-ended');
    else if (prior && (prior.sessionId !== next.sessionId || prior.pid !== next.pid ||
        prior.procStart !== next.procStart || prior.cwd !== next.cwd ||
        (prior.transcript && next.transcript && (prior.transcript.path !== next.transcript.path ||
          prior.transcript.dev !== next.transcript.dev)))) this.close('identity-changed');
    return !this.#closed;
  }

  async #observe(channel: ConversationChannel, session: ClaudeSession, adapter: ClaudeAdapter, poll: boolean): Promise<boolean> {
    const file = waiting(session) && this.#live && this.#session && sameClaudeSource(this.#session, session)
      ? await this.#live.readAsk() : null;
    if (this.#channel !== channel) return false;
    // A request read after the session row can already belong to the next wait.
    // Confirm the row before the notice tracker can retire that request's start.
    if (file && file.since > session.statusUpdatedAt! && file.since - session.statusUpdatedAt! <= START_SKEW_MS) {
      let latest;
      try { latest = await adapter.lookup(channel.pid, session); }
      catch (error) { await this.#miss(channel, error); return false; }
      if (this.#channel !== channel || !latest || !sameClaudeSource(session, latest) ||
          !waiting(latest) || latest.statusUpdatedAt !== session.statusUpdatedAt ||
          latest.waitingFor !== session.waitingFor) return false;
    }
    const end = this.#notices!.observe(session, file, this.#turns?.promptId ?? '', this.options.now(), poll);
    if (end.length) this.#append(end, null);
    if (this.#log.withdrawing) await this.#drain(channel, true);
    return this.#channel === channel && !this.#updating;
  }

  async #offer(channel: ConversationChannel, session: ClaudeSession, adapter: ClaudeAdapter): Promise<void> {
    const notices = this.#notices!;
    // A separate turn needs two independently authorized records. Recheck
    // after a slow file read, text delivery or the first handoff.
    for (let i = 0; i < 2 && notices.ready; i++) {
      if (!await this.#permitted(channel)) return;
      let latest;
      try { latest = await adapter.lookup(channel.pid, session); }
      catch (error) { return this.#miss(channel, error); }
      if (this.#channel !== channel) return;
      if (!latest) return this.#miss(channel);
      if (!this.#sameSession(session, latest) || !sameClaudeSource(session, latest) ||
          !await this.#permitted(channel, claudeSource(latest)) ||
          !await this.#observe(channel, latest, adapter, false) || !this.#turns) return;
      if (latest.statusUpdatedAt !== session.statusUpdatedAt || latest.waitingFor !== session.waitingFor) return;
      const event = notices.next(this.#turns.turnId, this.options.now(), candidate => this.#log.encodable(candidate));
      if (!event || !this.#log.fits(event)) return;
      if (!await this.#handoff(channel, current => {
        if (!this.#log.fits(event)) return true;
        if (!notices.fresh(this.options.now())) return true; // granted, but the evidence aged out
        if (!this.#log.send(channel, current, event)) return false;
        notices.delivered(event);
        this.#deliveredProducer = this.producer;
        return true;
      })) return;
    }
  }

  async tick(): Promise<void> {
    const channel = this.#channel;
    if (this.#running || !channel) return;
    this.#running = true;
    if (this.#openingReady) this.#readAfterSnapshot = false;
    this.#updating = false;
    try {
      if (!await this.#permitted(channel, this.#metadataMisses ? this.#source : null)) return;
      const adapter = await this.#adapter;
      if (this.#channel !== channel) return;
      if (!isClaudeAdapter(adapter)) {
        this.#adapterRead = this.#adapterFeed.tick(channel, adapter, binding => this.#permitted(channel, binding));
        try { await this.#adapterRead; } finally { this.#adapterRead = undefined; }
        await this.#drain(channel);
        await this.#adapterFeed.drainHistory(channel, () => this.#permitted(channel),
          record => this.#handoff(channel, current => channel.send(record, current) > 0));
        return;
      }
      // Only the poll numbers receipts. A reply cannot interrupt the final
      // consent check between measuring and sending a provisional card.
      while (this.#reservedReceipts.length) {
        const event = this.#reservedReceipts[0]!;
        if (!await this.#handoff(channel, current => {
          if (!this.#log.send(channel, current, event)) return false;
          this.#reservedReceipts.shift();
          this.#deliveredProducer = this.producer;
          return true;
        })) return;
      }
      if (this.#log.canSample && this.#receipts.length) this.#append(this.#receipts.splice(0, 8), null);
      const prior = this.#session;
      let next: ClaudeSession | null;
      try { next = await adapter.lookup(channel.pid, prior); }
      catch (error) { return await this.#miss(channel, error); }
      if (this.#channel !== channel) return;
      if (!next) return await this.#miss(channel);
      if (!this.#sameSession(prior, next)) return;
      if (!await this.#permitted(channel, claudeSource(next))) return;
      if (this.#notices && !await this.#observe(channel, next, adapter, true)) return;
      if (!next.transcript) {
        if (prior?.transcript) return await this.#miss(channel);
        this.#session = next; // A new session may wait indefinitely for its first prompt.
        this.#misses = 0;
        return;
      }
      // Pin the file as soon as it appears, even if this watch started before it existed.
      if (!prior?.transcript) this.#session = next;
      const replaced = prior?.transcript && !sameClaudeSource(prior, next);
      if (this.#slowPage && this.#slowPage.ino !== next.transcript.ino) this.#resetSlowPage();
      if (!this.#turns || replaced || (this.#resync && this.#log.needsSource)) {
        if (this.#notices && !await this.#permitted(channel, claudeSource(next))) return;
        let page;
        try { page = await adapter.snapshotView(next); }
        catch (error) { return await this.#miss(channel, error); }
        if (this.#channel !== channel) return;
        if (!page?.verified) {
          if (page?.retry) {
            const slow = this.#slowPage ??= { ino: next.transcript.ino, reads: 0 };
            if (++slow.reads < MAX_SLOW_PAGE_READS - READ_RETRIES) return;
            return await this.#miss(channel);
          }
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
        this.#resetSlowPage();
        // A replacement must qualify on its own. Never reuse the old file's
        // partial line, preview, pending events or history offsets.
        if (this.#log.reserved) return;
        if (this.#turns) {
          this.#retireClaude();
          this.#log.restart();
          this.#notices?.restart();
        }
        this.#session = next;
        this.#resync = false;
        if (replaced) this.#stopLive();
        this.#start = { before: page.before, prefix: page.prefix };
        this.#history = new History(next, this.#start, this.producer);
        this.#log.capabilities(page.events.length, page.partial);
        this.#log.append(page.events);
        this.#readAfterSnapshot = !this.#turns && next.status === 'busy';
        this.#turns = page.turns;
        this.#follower = adapter.followView(next, page);
        this.#lastLineAt = this.options.now();
      }
      let caughtUp = false;
      if (this.#log.needsSource && this.#follower) {
        if (!await this.#permitted(channel)) return;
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
        if (!result.lines.length && held && held === this.#follower.fragmentBytes && !this.#claude?.active) return await this.#miss(channel);
        caughtUp = result.atEnd && !this.#follower.fragmentBytes;
        if (result.lines.length && !this.#claude?.active) this.#claude?.invalidate();
        // A detach during I/O must not lose lines already consumed by the follower.
        for (const line of result.lines) {
          this.#claude?.proof?.line(line);
          const step = this.#turns.liveStep;
          const events = await this.#turns.readAsync(line);
          if (this.#closed || !this.#turns) return;
          this.#append(events, step);
          if (this.#resync) break;
        }
        if (result.lines.length || this.#follower.fragmentBytes) this.#lastLineAt = this.options.now();
        else if (this.#turns.endingSoon && this.options.now() - this.#lastLineAt >= 1_500) {
          const step = this.#turns.liveStep;
          this.#append(this.#turns.end(), step);
        }
      }
      this.#misses = 0;
      if (caughtUp && this.#notices?.ready && this.#log.pending) await this.#drain(channel);
      const moreText = await this.#sample(channel, caughtUp);
      await this.#drain(channel);
      this.#caughtUp = caughtUp;
      await this.#updateClaude(channel, next, adapter);
      if (caughtUp && !moreText && this.#notices?.ready && !this.#resync && !this.#log.pending) {
        await this.#offer(channel, next, adapter);
      }
      const history = this.#history;
      if (history && !this.#resync && this.#channel === channel) {
        await history.drain(channel,
          async () => await this.#permitted(channel) && this.#history === history && !this.#misses && !this.#resync,
          record => this.#handoff(channel, current => channel.send(record, current) > 0));
      }
    } catch (error) {
      if (!(error instanceof ClaudeMetadataUnreadable)) throw error;
      if (this.#channel === channel) this.#pauseMetadata();
    } finally {
      if (!this.#updating) this.#metadataMisses = 0;
      this.#running = false;
    }
    // The plugin can publish while the opening snapshot waits for credit.
    // Once it drains, make one fresh, authorized reading without waiting
    // for the next timer, even if the last grant arrived during dispatch.
    if (this.#openingReady && this.#channel === channel && !this.#updating) await this.tick();
  }
}

interface OpenSource {
  binding: Binding;
  source: Source;
  caps: Caps;
  qualified: boolean;
  checkInstalled?: () => Promise<boolean>;
  projection: AdapterProjection;
  cursor?: string;
}

/** New CLIs share the same journal, hop credit and withdrawal handoff as Claude. */
class AdapterFeed {
  #controller = new AbortController();
  #open?: OpenSource;
  #reason?: string;
  #published = false;
  #history?: PageHistory<string>;

  get source() { return this.#open?.qualified ? this.#open.binding : null; }

  constructor(readonly log: ConversationJournal, readonly now: () => number,
    readonly installed: (binding: Binding) => boolean, readonly inspect?: typeof readRoot) {}

  reset(): Promise<void> {
    this.#controller.abort();
    this.#controller = new AbortController();
    const source = this.#open?.source;
    this.#open = undefined;
    this.#history = undefined;
    this.#reason = undefined;
    if (this.#published) this.log.restart();
    this.#published = false;
    return source?.close().catch(() => undefined) ?? Promise.resolve();
  }

  requestHistory(raw: unknown, channel: ConversationChannel): boolean {
    return this.#history?.request(raw, channel) === true;
  }

  async drainHistory(channel: ConversationChannel, permitted: () => Promise<boolean>,
    send: (record: Record<string, unknown>) => Promise<boolean>): Promise<void> {
    const history = this.#history;
    if (history) await history.drain(channel, async () => await permitted() && this.#history === history, send);
  }

  #unavailable(reason: string, gap = false, qualification: 'unavailable' | 'contract-only' = 'unavailable'): void {
    if (reason === this.#reason) return;
    if (this.#published) this.log.restart();
    this.#published = true;
    this.#reason = reason;
    this.log.capabilities(0, false, qualification, reason);
    if (gap) this.log.append([screenedEvent('view:adapter-gap', 'status',
      { status: 'gap', metadata: { reason, liveBoundary: 0 } })]);
  }

  async tick(channel: ConversationChannel, adapter: Adapter | null, permitted: (binding?: Binding) => Promise<boolean>): Promise<void> {
    const { root } = channel;
    if (!adapter || !root || root.pid !== channel.pid || root.sid !== channel.sid || root.identity !== channel.identity) {
      return this.#unavailable(adapter ? 'capture-owner-unavailable' : 'capture-unsupported');
    }
    const { signal } = this.#controller;
    const prior = this.#open;
    if (!prior && this.log.pending) return;
    try {
      const result = await probeRoot(adapter, root, prior?.binding ?? null, signal, this.inspect);
      if (signal.aborted || !await permitted(result.state === 'bound' ? result.binding : undefined)) return;
      if (result.state !== 'bound' || channel.bindingAllowed?.(result.binding) === false) {
        if (prior) await this.reset();
        if (await permitted()) this.#unavailable(result.state === 'bound' ? 'capture-refused' : `capture-${result.state}`);
        return;
      }
      const qualified = channel.captureInstalled ? await channel.captureInstalled(result.binding) : this.installed(result.binding);
      if (signal.aborted || !await permitted(result.binding)) return;
      if (prior && prior.qualified !== qualified) {
        await this.reset();
        if (!qualified && await permitted()) this.#unavailable('capture-unqualified', false, 'contract-only');
        return;
      }
      if (!prior) {
        if (this.log.pending || !this.log.canSample) return;
        const source = await adapter.open(result.binding, signal);
        try {
          if (signal.aborted) { await source.close(); return; }
          const caps = source.caps();
          if (!caps.history && !caps.follow) {
            await source.close();
            if (!signal.aborted) this.#unavailable('capture-unqualified');
            return;
          }
          const binding = result.binding;
          const open = this.#open = { binding, source, caps, qualified,
            checkInstalled: channel.captureInstalled && (() => channel.captureInstalled!(binding)),
            projection: new AdapterProjection(this.now) };
          if (await permitted() && !signal.aborted) {
            if (open.qualified) await this.#initial(adapter, root, open, signal, permitted);
            else this.#unavailable('capture-unqualified', false, 'contract-only');
          }
        } catch (error) {
          if (this.#open?.source === source) {
            this.#open = undefined;
            await source.close();
          } else if (!signal.aborted) await source.close();
          throw error;
        }
        return;
      }
      const caps = prior.source.caps();
      if (caps.history !== prior.caps.history || caps.follow !== prior.caps.follow || caps.waits !== prior.caps.waits) {
        await this.reset();
        if (await permitted()) this.#unavailable('capture-capabilities-changed');
        return;
      }
      if (!prior.qualified) return;
      if (prior.cursor === undefined) {
        await this.#initial(adapter, root, prior, signal, permitted);
        return;
      }
      if (this.log.pending || !this.log.canSample) return;
      const expired = prior.projection.expire();
      if (expired.length) this.log.append(expired);
      if (!prior.caps.follow) return;
      const page = await prior.source.poll(prior.cursor);
      if (!await this.#verified(adapter, root, prior, signal, permitted)) return;
      const events = prior.projection.project(page.items, prior.caps, true);
      prior.cursor = page.cursor;
      this.log.append(events);
    } catch {
      if (signal.aborted) return;
      const gap = !!prior && this.#published;
      if (this.#open) await this.reset();
      if (await permitted()) this.#unavailable(gap ? 'capture-gap' : 'capture-unavailable', gap);
    }
  }

  async #verified(adapter: Adapter, root: NonNullable<ConversationChannel['root']>, open: OpenSource,
    signal: AbortSignal, permitted: () => Promise<boolean>) {
    const result = await probeRoot(adapter, root, open.binding, signal, this.inspect);
    const qualified = result.state === 'bound' && await open.checkInstalled?.() !== false;
    if (signal.aborted || !await permitted()) return false;
    if (qualified) return true;
    await this.reset();
    if (await permitted()) {
      if (result.state === 'bound') this.#unavailable('capture-unqualified', false, 'contract-only');
      else this.#unavailable(`capture-${result.state}`);
    }
    return false;
  }

  async #initial(adapter: Adapter, root: NonNullable<ConversationChannel['root']>, open: OpenSource,
    signal: AbortSignal, permitted: () => Promise<boolean>) {
    const page: Page = await open.source.snapshot();
    if (!await this.#verified(adapter, root, open, signal, permitted)) return;
    const { caps } = open;
    const events = open.projection.project(caps.history ? page.items : [], caps, false);
    if (this.#published) this.log.restart();
    this.#published = true;
    this.#reason = undefined;
    open.cursor = page.cursor;
    const reason = !caps.history ? 'live-only' : !caps.follow ? 'history-only' :
      page.partial ? 'partial-history' : undefined;
    this.log.capabilities(events.length, page.partial, 'installed-qualified', reason);
    this.log.append(events);
    if (caps.history && page.before !== undefined) {
      this.#history = new PageHistory(page.before, this.log.producer, async before => {
        const older = await open.source.snapshot(before);
        if (!await this.#verified(adapter, root, open, signal, permitted)) return null;
        return { before: older.before === before ? null : older.before ?? null, partial: older.partial,
          events: open.projection.fork().project(older.items, caps, false) };
      });
    }
  }
}
