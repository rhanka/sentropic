import type { ChatView } from '../broker/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import { CursorSeal } from './cursor.ts';
import { ChatFeed, type ClaudeViewHistory, type Match } from './feed.ts';
import { VolatileJournal, type Checkpoint, type ProjectionStore } from './journal.ts';

// channelId survives the broker's parked terminal resume, but a fresh open
// (including another tab of the same owner) receives a different random id.
function binding(owner: BrowserSession, view: ChatView): string {
  return JSON.stringify([owner.siteSessionId, owner.userId, owner.tenantId, owner.meshId, view.connectionId,
    view.channelId, view.nodeId, view.enrolmentRef, view.sid, view.generation, view.incarnation, view.shareRevision]);
}

interface Active {
  view: ChatView;
  binding: string;
  feed: ChatFeed;
  parkedUntil?: number;
  receivedThrough?: number;
  resume?: (cursor: string) => Checkpoint | undefined;
  /** The answers left without proof when this view was parked. */
  late?: Match[];
  /** An open request may need a fresh offer when the view comes back. */
  answerable?: boolean;
}

type StoreFactory = (key: CursorSeal, scope: string, resume?: Checkpoint) => ProjectionStore;

export class ChatViews {
  readonly #key = new CursorSeal();
  readonly #active = new Map<string, Active>();
  readonly #claude = new WeakMap<ChatView, ClaudeViewHistory>();
  readonly #store: StoreFactory;

  constructor(store: StoreFactory = (key, scope, resume) => new VolatileJournal(key, scope, resume)) {
    this.#store = store;
  }

  get(view: ChatView): ChatFeed | undefined {
    const current = this.#active.get(view.chatViewRef);
    if (current?.view === view && !current.parkedUntil && !current.feed.closed) return current.feed;
  }

  // Called only with a freshly resolved, authorized mapping from the broker.
  open(owner: BrowserSession, view: ChatView, now: number, cursor?: string) {
    this.sweep(now);
    const id = binding(owner, view);
    const current = this.#active.get(view.chatViewRef);
    if (current) {
      if (current.binding !== id || !this.get(view)) return;
      return { feed: current.feed, fresh: false, continued: false };
    }
    let resume: Checkpoint | undefined;
    let replayThrough = 0;
    let late: Match[] = [];
    let retold = false;
    for (const prior of this.#active.values()) {
      if (id !== prior.binding) continue;
      if (cursor && prior.parkedUntil && prior.parkedUntil > now) {
        // The same phone on the same channel: the receipts of its answers still settle them. A card
        // that may still be offered is told again, from the start, even if its offer was suppressed.
        const checkpoint = prior.resume?.(cursor);
        if (checkpoint) {
          late = prior.late ?? [];
          if (prior.answerable) retold = true;
          else resume = checkpoint;
        }
      }
      if (resume) replayThrough = prior.receivedThrough ?? 0;
      this.remove(prior.view);
    }
    // Reserve each view's entire 1 MiB allowance against the process cap.
    if (this.#active.size >= 16) return;
    const store = this.#store(this.#key, JSON.stringify([id, view.chatViewRef]), resume);
    const claude = this.#claude.get(view) ?? { readingSequence: 0, resultSequence: 0, receipts: new Map() };
    this.#claude.set(view, claude);
    const feed = new ChatFeed(view.sid, store, replayThrough, claude);
    this.#active.set(view.chatViewRef, { view, binding: id, feed, receivedThrough: replayThrough });
    if (cursor && !resume && !retold) feed.unavailable('gap');
    // A valid cursor can also require a full reread. Match only on the original producer.
    for (const match of late) feed.unproven.add(match);
    return { feed, fresh: true, continued: !!resume };
  }

  park(view: ChatView, now: number) {
    const current = this.#active.get(view.chatViewRef);
    if (current?.view !== view || current.parkedUntil) return;
    current.parkedUntil = now + 30_000;
    current.receivedThrough = Math.max(current.receivedThrough ?? 0, current.feed.store.head.cliSeq);
    current.resume = current.feed.store.checkpoints(now);
    current.answerable = current.feed.answerable(now);
    current.feed.close();
    current.late = current.feed.late();
  }

  remove(view: ChatView) {
    const current = this.#active.get(view.chatViewRef);
    if (current?.view !== view) return;
    this.#active.delete(view.chatViewRef);
    current.feed.close();
  }

  sweep(now: number) {
    for (const { view, feed, parkedUntil } of this.#active.values()) {
      if (parkedUntil && now >= parkedUntil) this.remove(view);
      else feed.pending(now);
    }
  }
}
