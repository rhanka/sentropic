import { isOrderId } from '../catalogue/conn-state.ts';
import { REQUEST_LIMIT_MS } from '../chat/reader.ts';
import { KILL_PATH, readStopAnswer } from './kill.ts';
import type { StopAnswer } from './kill.ts';

/** A stop that a person asked for. */
export interface StopOrder {
  readonly orderId: string;
  /** Only to remove a workstation. No screen of this page does. */
  readonly revokeKey: boolean;
}
/** `silent`: no clear answer came. The order is on its way again, as it is after `writing`. */
export type StopNews = 'placed' | 'silent' | StopAnswer;

/** Without a word of the site, the order leaves again after this long. */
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
 * number to whichever server answers, forgotten only once it is done or was lifted since.
 */
export function stopOrders({ owner, win, fetcher, schedule, leaves, changed, signIn }: Options) {
  const doc = win?.document;
  const place = 'stop-order:' + JSON.stringify(owner);
  // A browser can refuse to keep anything: the order then lasts as long as this page.
  let held: StopOrder | undefined;
  let request: AbortController | undefined;
  let cancelWait: (() => void) | undefined;
  let disposed = false;

  function pending(): StopOrder | undefined {
    try {
      const { orderId, revokeKey } = JSON.parse(win?.localStorage.getItem(place) ?? '{}');
      if (isOrderId(orderId)) held = { orderId, revokeKey: revokeKey === true };
    } catch { /* nothing to read there */ }
    return held;
  }

  function forget({ orderId }: StopOrder) {
    // Another tab can have placed the next one.
    if (pending()?.orderId !== orderId) return;
    held = undefined;
    try { win?.localStorage.removeItem(place); } catch { /* it was never kept */ }
  }

  /** Sends the order that waits, if there is one. `now`: whatever is left of its wait. */
  function go(now = false) {
    const order = pending();
    if (!order || disposed || request || (cancelWait && !now)) return;
    cancelWait?.();
    cancelWait = undefined;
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
    if (disposed || asked !== request) return;
    request = undefined;
    const answer = reply && readStopAnswer(reply.status, body, order.orderId);
    if (answer && answer !== 'writing') forget(order);
    else {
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
    get pending() { return pending(); },
    go,
    /** One gesture of the person is one order. Until it is done, the next gesture sends the same one again. */
    place() {
      if (!pending()) {
        held = { orderId: crypto.randomUUID(), revokeKey: false };
        try { win?.localStorage.setItem(place, JSON.stringify(held)); } catch { /* it lasts as long as this page */ }
      }
      changed('placed');
      go(true);
    },
    dispose() {
      disposed = true;
      request?.abort();
      cancelWait?.();
      doc?.removeEventListener('visibilitychange', wake);
      win?.removeEventListener('online', wake);
    },
  };
}
