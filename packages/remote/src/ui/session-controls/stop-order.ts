import { isOrderId } from '../catalogue/conn-state.ts';
import { REQUEST_LIMIT_MS } from '../chat/reader.ts';
import { KILL_PATH, readStopAnswer } from './kill.ts';
import type { StopAnswer } from './kill.ts';

/** A stop that a person asked for. */
export interface StopOrder {
  readonly orderId: string;
  readonly placedAt: number;
  readonly misses: number;
  /** Only to remove a workstation. No screen of this page does. */
  readonly revokeKey: boolean;
}
/** `silent`: no clear answer came. The order is on its way again, as it is after `writing`. */
export type StopNews = 'placed' | 'silent' | 'forgotten' | 'unconfirmed' | StopAnswer;

/** Do not replay an old gesture after a long absence. */
const MAX_AGE_MS = 10 * 60_000;
const MAX_MISSES = 3;
const AGAIN_MS = 2_000;
const LONGEST_MS = 30_000;

interface Options {
  /** Whose order it is. The storage of the browser is the one of the site. */
  readonly owner: readonly string[];
  readonly win: Window | null;
  readonly fetcher: typeof fetch;
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
  /** One more try leaves now. */
  leaves(): void;
  changed(news: StopNews): void;
  /** The site asks who this is. The order waits here for the owner to sign in again. */
  signIn(): void;
}

/**
 * The stop of this page, until the site confirms that it has written it: kept before it leaves, sent again under the same
 * number to whichever server answers, until it settles, expires or repeatedly gets an unrecognized reply.
 */
export function stopOrders({ owner, win, fetcher, schedule, leaves, changed, signIn }: Options) {
  const doc = win?.document;
  const place = 'stop-order:' + JSON.stringify(owner);
  // A browser can refuse to keep anything: the order then lasts as long as this page.
  let held: StopOrder | undefined;
  let request: AbortController | undefined;
  let cancelWait: (() => void) | undefined;
  let disposed = false;

  let store: Storage | undefined;
  let unconfirmed = false;
  let legacySuccess = false;
  const expired = (at: number) => !Number.isSafeInteger(at) || at > Date.now() || Date.now() - at >= MAX_AGE_MS;

  function restore() {
    for (const name of ['localStorage', 'sessionStorage'] as const) {
      try {
        const storage = win?.[name];
        const raw = storage?.getItem(place);
        if (!raw) continue;
        const { orderId, revokeKey, placedAt, misses } = JSON.parse(raw);
        if (isOrderId(orderId) && !expired(placedAt) && Number.isSafeInteger(misses) && misses >= 0 && misses < MAX_MISSES) {
          store = storage;
          held = { orderId, revokeKey: revokeKey === true, placedAt, misses };
          return;
        }
        storage?.removeItem(place);
        unconfirmed = true;
      } catch { /* Try tab storage if the browser refuses shared storage. */ }
    }
  }

  function keep(order: StopOrder) {
    held = order;
    if (store) {
      try { store.setItem(place, JSON.stringify(order)); return; }
      catch {
        try { store.removeItem(place); } catch { /* Storage became inaccessible. */ }
        store = undefined;
      }
    }
    for (const name of ['localStorage', 'sessionStorage'] as const) {
      try {
        const storage = win?.[name];
        storage?.setItem(place, JSON.stringify(order));
        store = storage;
        return;
      } catch { /* The page can still send it from memory. */ }
    }
  }

  function current() {
    if (!store) return true;
    try { return JSON.parse(store.getItem(place) ?? '{}').orderId === held?.orderId; }
    catch { return true; }
  }

  function forget(remove: boolean) {
    if (remove && current()) {
      try { store?.removeItem(place); } catch { /* Storage is no longer accessible. */ }
    }
    held = store = undefined;
    legacySuccess = false;
    cancelWait?.();
    cancelWait = undefined;
    request?.abort();
    request = undefined;
  }

  function superseded() {
    if (!held || current()) return false;
    forget(false);
    changed('forgotten');
    return true;
  }

  const storageChanged = (event: StorageEvent) => {
    if (event.key === place || event.key === null) superseded();
  };
  restore();
  win?.addEventListener('storage', storageChanged);

  /** Sends the order that waits, if there is one. `now`: whatever is left of its wait. */
  function go(now = false) {
    if (disposed || superseded()) return;
    const order = held;
    if (!order || request || (cancelWait && !now)) return;
    cancelWait?.();
    cancelWait = undefined;
    if (expired(order.placedAt)) {
      forget(true);
      unconfirmed = true;
      changed('unconfirmed');
      return;
    }
    void send(order);
  }

  async function send(order: StopOrder) {
    const asked = request = new AbortController();
    leaves();
    const cancelLimit = schedule(REQUEST_LIMIT_MS, () => { asked.abort(); settle(asked, order); });
    try {
      const reply = await fetcher(KILL_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'idempotency-key': order.orderId },
        body: JSON.stringify({ orderId: order.orderId, revokeKey: order.revokeKey }),
        signal: asked.signal,
      });
      settle(asked, order, reply, await reply.json().catch(() => null));
    } catch { settle(asked, order); } finally { cancelLimit(); }
  }

  function settle(asked: AbortController, order: StopOrder, reply?: Response, body?: unknown) {
    // Past its limit an answer says nothing any more: the same order leaves again.
    if (disposed || asked !== request || superseded()) return;
    request = undefined;
    const answer = reply && readStopAnswer(reply.status, body, order.orderId);
    if (answer && answer !== 'writing') forget(true);
    else {
      // Neither a network cut nor a login challenge is evidence of an incompatible site.
      if (reply && reply.status !== 401 && !answer) {
        // A gateway failure does not mean the site acted on this gesture.
        if (reply.ok && body && typeof body === 'object' && !('orderId' in body)) legacySuccess = true;
        const misses = order.misses + 1;
        if (misses >= MAX_MISSES) {
          forget(true);
          unconfirmed = true;
          changed('unconfirmed');
          return;
        }
        keep({ ...order, misses });
      }
      const seconds = Number(reply?.headers.get('retry-after'));
      cancelWait = schedule(seconds > 0 ? Math.min(seconds * 1_000, LONGEST_MS) : AGAIN_MS, () => { cancelWait = undefined; go(); });
    }
    changed(answer ?? 'silent');
    if (reply?.status === 401) signIn();
  }

  // Back on this page or on the network: do not sit out the rest of the wait.
  const wake = () => { if (doc?.visibilityState !== 'hidden') go(true); };
  doc?.addEventListener('visibilitychange', wake);
  win?.addEventListener('online', wake);

  return {
    get pending() { return held; },
    get volatile() { return !!held && !store; },
    get unconfirmed() { return unconfirmed; },
    lifted(unnumbered: boolean) {
      unconfirmed = false;
      // A legacy server cannot recognize a replay after another device has reopened it.
      if (unnumbered && legacySuccess) {
        forget(true);
        changed('forgotten');
      }
    },
    go,
    /** One gesture of the person is one order. Until it is done, the next gesture sends the same one again. */
    place() {
      unconfirmed = false;
      if (!held) keep({ orderId: crypto.randomUUID(), revokeKey: false, placedAt: Date.now(), misses: 0 });
      changed('placed');
      go(true);
    },
    dispose() {
      disposed = true;
      win?.removeEventListener('storage', storageChanged);
      request?.abort();
      cancelWait?.();
      doc?.removeEventListener('visibilitychange', wake);
      win?.removeEventListener('online', wake);
    },
  };
}
