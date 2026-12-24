import type { ChatView } from '../broker/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import { CursorSeal } from './cursor.ts';
import { ChatFeed } from './feed.ts';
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
}

type StoreFactory = (key: CursorSeal, scope: string, resume?: Checkpoint) => ProjectionStore;

export class ChatViews {
  readonly #key = new CursorSeal();
  readonly #active = new Map<string, Active>();
  readonly #store: StoreFactory;
  /** The view is still the conversation of the current mapping of its terminal (`RemoteBroker.chatBound`). */
  readonly #bound: (view: ChatView) => boolean;

  constructor(store: StoreFactory = (key, scope, resume) => new VolatileJournal(key, scope, resume),
              bound: (view: ChatView) => boolean = () => true) {
    this.#store = store;
    this.#bound = bound;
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
    for (const prior of this.#active.values()) {
      if (id !== prior.binding) continue;
      if (cursor && prior.parkedUntil && prior.parkedUntil > now) resume = prior.resume?.(cursor);
      if (resume) replayThrough = prior.receivedThrough ?? 0;
      this.remove(prior.view);
    }
    // Reserve each view's entire 1 MiB allowance against the process cap.
    if (this.#active.size >= 16) return;
    const store = this.#store(this.#key, JSON.stringify([id, view.chatViewRef]), resume);
    const feed = new ChatFeed(view.sid, store, replayThrough);
    this.#active.set(view.chatViewRef, { view, binding: id, feed, receivedThrough: replayThrough });
    if (cursor && !resume) feed.unavailable('gap');
    return { feed, fresh: true, continued: !!resume };
  }

  /**
   * The older turns of a live view. They live with its feed, and so with the single watch of its mapping (review r2
   * M4, M10): a feed that ends takes them along, a page that comes later finds nothing to enter, and at most as
   * many views as feeds keep any.
   */
  older(view: ChatView) {
    return this.get(view)?.older;
  }

  park(view: ChatView, now: number) {
    const current = this.#active.get(view.chatViewRef);
    if (current?.view !== view || current.parkedUntil) return;
    current.parkedUntil = now + 30_000;
    current.receivedThrough = Math.max(current.receivedThrough ?? 0, current.feed.store.head.cliSeq);
    current.resume = current.feed.store.checkpoints(now);
    current.feed.close();
  }

  remove(view: ChatView) {
    const current = this.#active.get(view.chatViewRef);
    if (current?.view !== view) return;
    this.#active.delete(view.chatViewRef);
    current.feed.close();
  }

  sweep(now: number) {
    for (const { view, feed, parkedUntil } of this.#active.values()) {
      // A view whose terminal is gone ends with it, also one that had no watch of its own: a terminal-only view
      // after a retired watch (review r3 M13). Its place goes to the next terminal.
      if (parkedUntil ? now >= parkedUntil : !this.#bound(view)) this.remove(view);
      else feed.pending(now);
    }
  }
}
