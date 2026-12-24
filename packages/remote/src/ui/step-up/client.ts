import {
  STEP_UP_BLANK_PATH,
  STEP_UP_CHANNEL_NAME_R3,
  STEP_UP_CLOSED_GRACE_MS,
  STEP_UP_POLL_MS,
  STEP_UP_POPUP_FEATURES,
  STEP_UP_POPUP_NAME,
  STEP_UP_READY_MESSAGE,
  STEP_UP_RETRY_MS,
  STEP_UP_START_MESSAGE,
  STEP_UP_TICKET_TTL_MS,
  STEP_UP_CHALLENGE_TTL_MS,
  STEP_UP_TIMEOUT_MS,
  isStepUpDoneMessage,
} from './port.ts';
import type {
  StepUpBroadcastChannel,
  StepUpCeremony,
  StepUpCeremonyHandlers,
  StepUpClientPort,
  StepUpFlowOutcome,
  StepUpPopupWindow,
} from './port.ts';

export type StepUpSchedule = (delayMs: number, callback: () => void) => () => void;

type PopupWindow = Pick<Window, 'closed' | 'close' | 'postMessage'>;

const START_TICKET = /^[A-Za-z0-9_-]{22}$/;
/** The person is back on this page: from another window, or from another tab of a phone. */
const FRONT = ['focus', 'visibilitychange'] as const;

export interface MessageTarget {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: typeof FRONT[number], listener: (event: Event) => void): void;
  removeEventListener(type: typeof FRONT[number], listener: (event: Event) => void): void;
}

export interface BrowserStepUpClientOptions {
  readonly blankPath?: string;
  readonly wakeChannelName?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly closedGraceMs?: number;
  readonly retryMs?: number;
  readonly ticketTtlMs?: number;
  readonly baseHref?: string;
  /** The window of this page: the popup talks back to it, and the person comes back to it. */
  readonly messageTarget?: MessageTarget;
  readonly window?: Pick<Window, 'location' | 'open'> & {
    readonly BroadcastChannel?: typeof BroadcastChannel;
  };
  readonly openPopup?: (url: string, name: string, features: string) => PopupWindow | null;
  readonly createChannel?: (name: string) => StepUpBroadcastChannel | null;
  readonly schedule?: StepUpSchedule;
}

const defaultSchedule: StepUpSchedule = (delayMs, callback) => {
  // A far-future expiry (broker clock skew, malformed challenge) must not overflow the
  // 32-bit timer and fire at once: clamp like `systemClock` does and let the expiry win.
  const timer = setTimeout(callback, Math.min(Math.max(0, delayMs), 2_147_483_647));
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

function defaultBaseHref(win?: Pick<Window, 'location'>): string {
  return win?.location?.href ?? (typeof window !== 'undefined' ? window.location.href : 'https://localhost/');
}

function defaultOpenPopup(win?: Pick<Window, 'open'>) {
  return (url: string, name: string, features: string): PopupWindow | null => {
    const target = win ?? (typeof window === 'undefined' ? undefined : window);
    if (!target || typeof target.open !== 'function') return null;
    try {
      // Never `noopener`: the ceremony needs the checked opener → popup handoff.
      const opened = (target.open as Window['open'])(url, name, features) as PopupWindow | null;
      return opened ?? null;
    } catch {
      return null;
    }
  };
}

function defaultCreateChannel(win?: { readonly BroadcastChannel?: typeof BroadcastChannel }) {
  return (name: string): StepUpBroadcastChannel | null => {
    const Ctor = win?.BroadcastChannel ?? (typeof BroadcastChannel === 'function' ? BroadcastChannel : undefined);
    if (!Ctor) return null;
    try {
      return new Ctor(name) as unknown as StepUpBroadcastChannel;
    } catch {
      return null;
    }
  };
}

/**
 * Opener side of §2.4. `openCeremony` must be called from the user's click handler: it opens
 * the blank, parameter-less popup synchronously — before it returns and before any await —
 * and never `noopener`. The ticket only arrives later, over the live socket; `start` hands it
 * to the already-open popup exactly once. No URL, fetch or BroadcastChannel ever carries a
 * ticket, a challenge or a target: the popup alone POSTs `/auth/step-up/start`, and the
 * server derives `purpose` and `targetId`.
 */
export function createBrowserStepUpClient(
  options: BrowserStepUpClientOptions = {},
): StepUpClientPort {
  const win = options.window;
  const baseHref = options.baseHref ?? defaultBaseHref(win);
  const blankUrl = new URL(options.blankPath ?? STEP_UP_BLANK_PATH, baseHref).href;
  const wakeChannelName = options.wakeChannelName ?? STEP_UP_CHANNEL_NAME_R3;
  const timeoutMs = options.timeoutMs ?? STEP_UP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? STEP_UP_POLL_MS;
  const closedGraceMs = options.closedGraceMs ?? STEP_UP_CLOSED_GRACE_MS;
  const retryMs = options.retryMs ?? STEP_UP_RETRY_MS;
  const ticketTtlMs = options.ticketTtlMs ?? STEP_UP_TICKET_TTL_MS;
  const openPopup = options.openPopup ?? defaultOpenPopup(win);
  const createChannel = options.createChannel ?? defaultCreateChannel(win);
  const schedule = options.schedule ?? defaultSchedule;
  const messageTarget = options.messageTarget ??
    ((win ?? (typeof window === 'undefined' ? undefined : window)) as unknown as MessageTarget | undefined);
  const now = () => Date.now();
  const origin = () => {
    try { return new URL(baseHref).origin; } catch { return baseHref; }
  };

  // True while a ceremony of this client owns a popup: a second click must not open a second one.
  let flowOpen = false;

  return {
    openCeremony(signal: AbortSignal, handlers: StepUpCeremonyHandlers = {}): StepUpCeremony {
      // Synchronous, inside the gesture, before any await: a popup cannot be opened later.
      flowOpen = true;
      const popup = openPopup(blankUrl, STEP_UP_POPUP_NAME, STEP_UP_POPUP_FEATURES);
      return track(popup, signal, handlers);
    },
  };

  function track(
    popup: PopupWindow | null,
    signal: AbortSignal,
    handlers: StepUpCeremonyHandlers,
  ): StepUpCeremony {
    let resolveDone!: (outcome: StepUpFlowOutcome) => void;
    const donePromise = new Promise<StepUpFlowOutcome>((resolve) => { resolveDone = resolve; });
    let settled = false;
    let started = false;
    let posted = false;
    let readyReceived = false;
    let wakeRetried = false;
    let pendingTicket: string | undefined;
    // A wake-up seen while the ticket is handed off reads as our done page, which broadcasts
    // before closing itself: the close is then not reported. It carries no identity:
    // `pending()` reports the close when it came from another tab instead. A wake-up seen
    // before any handoff is untrusted and suppresses nothing.
    let wakeAfterHandoff = false;
    // `step-up-pending` answers received since our popup closed, or since `front`: see `pending()`.
    let pendingSinceClose = 0;
    let detached = false;
    // The person came back to this page after a wake-up, and the popup is still open: see `pending()`.
    let front = false;
    let cancelFront: (() => void) | undefined;
    let cancelTimeout: (() => void) | undefined;
    let cancelPoll: (() => void) | undefined;
    let cancelGrace: (() => void) | undefined;
    let cancelRetry: (() => void) | undefined;
    const channels: (StepUpBroadcastChannel | null)[] = [];

    function cleanup(closePopup: boolean) {
      cancelTimeout?.();
      cancelTimeout = undefined;
      cancelPoll?.();
      cancelPoll = undefined;
      cancelGrace?.();
      cancelGrace = undefined;
      cancelRetry?.();
      cancelRetry = undefined;
      cancelFront?.();
      cancelFront = undefined;
      for (const channel of channels) {
        channel?.removeEventListener('message', onChannelMessage);
        detach(channel);
      }
      channels.length = 0;
      messageTarget?.removeEventListener('message', onWindowMessage);
      for (const type of FRONT) messageTarget?.removeEventListener(type, onFront);
      signal.removeEventListener('abort', onAbort);
      flowOpen = false;
      if (closePopup) closeQuietly(popup);
    }

    // The ready beacon is accepted only from our own popup and our own origin; only then,
    // once the ticket is also held, is the ticket posted — exactly once, and the local
    // copy is erased immediately.
    function onWindowMessage(event: MessageEvent) {
      if (posted) return;
      if (event.origin !== origin()) return;
      if (event.source !== (popup as unknown)) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || (data as { t?: unknown }).t !== STEP_UP_READY_MESSAGE) return;
      readyReceived = true;
      postTicketIfHeld();
    }

    function postTicketIfHeld() {
      if (posted || !readyReceived || !pendingTicket || !popup) return;
      // The popup closed between its ready beacon and the handoff: `postMessage` to a
      // closed window is silently dropped, so settle instead of recording a phantom handoff
      // that would pin the ceremony until expiry. The ticket never left this tab, so the
      // surfaces may re-hand it on an explicit fresh gesture.
      try {
        if (popup.closed) {
          settle({ status: 'popup-closed' }, false);
          return;
        }
      } catch {
        settle({ status: 'popup-closed' }, false);
        return;
      }
      const ticket = pendingTicket;
      pendingTicket = undefined; // the ticket leaves this tab exactly once
      posted = true;
      // The ticket is on the popup now: drop any grace armed by an earlier close poll, so it
      // cannot settle a handed-off ceremony.
      cancelGrace?.();
      cancelGrace = undefined;
      try {
        popup.postMessage({ t: STEP_UP_START_MESSAGE, startTicket: ticket }, origin());
      } catch {
        settle({ status: 'failed', reason: 'handoff-failed' }, false);
      }
    }

    function settle(outcome: StepUpFlowOutcome, closePopup: boolean) {
      if (settled) return;
      settled = true;
      cleanup(closePopup);
      resolveDone(outcome);
    }

    function onAbort() {
      settle({ status: 'cancelled' }, true);
    }

    function onChannelMessage(event: { readonly data: unknown }) {
      // r4 §2.4: every broadcast is an untrusted wake-up hint only. It may trigger one retry
      // and must never settle the ceremony — neither as completed nor as failed. Only broker
      // outcomes (granted, terminal refusal, expiry, connection loss, user cancel) settle.
      if (!isStepUpDoneMessage(event.data)) return;
      wakeOnce();
    }

    function reportDetached() {
      if (settled || detached) return;
      detached = true;
      handlers.onDetached?.();
    }

    // The person is back on this page and the popup is still open: it can be lost behind other
    // windows, or show a page that failed. The ceremony goes on, and starting over is offered at
    // once. Our done page wakes this one up before it closes and gives the focus back, hence the
    // grace. A popup that reads as closed is told by its own poll.
    function onFront({ target }: Event) {
      if ((target as Document | null)?.visibilityState === 'hidden') return;
      cancelFront?.();
      cancelFront = schedule(closedGraceMs, () => {
        cancelFront = undefined;
        if (!started) return;
        if (wakeAfterHandoff) front = true;
        else if (!popupClosed()) reportDetached();
      });
    }

    // One wake-up triggers exactly one retry and never settles the ceremony. A wake-up
    // seen while the ticket is handed off reads as our done page, so a closed popup
    // afterwards is its self-close: arm suppression and drop any armed close grace. A
    // wake-up seen before any handoff is untrusted (any same-origin tab can broadcast the
    // single key): it still triggers the one retry but never suppresses and never cancels
    // the grace, so a close still settles. Only a broker outcome settles otherwise.
    function wakeOnce() {
      if (posted) {
        wakeAfterHandoff = true;
        cancelGrace?.();
        cancelGrace = undefined;
      }
      if (wakeRetried) return;
      wakeRetried = true;
      if (handlers.onWake) handlers.onWake();
      else handlers.onRetry?.();
    }

    // §8.3: while the challenge is pending, also retry on a 2 s timer (BroadcastChannel may be unavailable).
    function armRetry() {
      const tick = () => {
        if (settled) return;
        handlers.onRetry?.();
        cancelRetry = schedule(retryMs, tick);
      };
      cancelRetry = schedule(retryMs, tick);
    }

    function popupClosed(): boolean {
      try { return Boolean(popup?.closed); } catch { return false; }
    }

    function checkClosed() {
      if (settled) return;
      if (popupClosed()) {
        // Before the handoff nothing can follow: settle after the grace. After it, closed is
        // no proof of a close: a provider page with `Cross-Origin-Opener-Policy: same-origin`
        // cuts the popup from this window, which then reads it as closed while the person
        // confirms. The challenge stays pending until the broker or the endpoint answers,
        // it expires, or the person starts over, which `onDetached` lets the surfaces offer.
        if (posted && wakeAfterHandoff) return;
        if (!cancelGrace) {
          cancelGrace = schedule(closedGraceMs, () => {
            cancelGrace = undefined;
            if (posted) reportDetached();
            else settle({ status: 'popup-closed' }, false);
          });
        }
        return;
      }
      cancelPoll = schedule(pollIntervalMs, checkClosed);
    }

    // Early exits share the same done() promise: pre-aborted or popup-blocked.
    const blocked = signal.aborted || !popup;
    if (blocked) {
      flowOpen = false;
      if (signal.aborted) {
        closeQuietly(popup);
        resolveDone({ status: 'cancelled' });
      } else {
        // Popup blocker: the caller renders the second-gesture « Continuer la vérification » button.
        resolveDone({ status: 'failed', reason: 'popup-blocked' });
      }
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
      messageTarget?.addEventListener('message', onWindowMessage);
      for (const type of FRONT) messageTarget?.addEventListener(type, onFront);
      // The closed-poll and the timeout run from the open: the popup may sit blank until
      // the ticket arrives over the socket.
      cancelTimeout = schedule(timeoutMs, () => {
        cancelTimeout = undefined;
        settle({ status: 'timeout' }, true);
      });
      cancelPoll = schedule(pollIntervalMs, checkClosed);
    }

    return {
      popup,
      get started() { return started; },
      get handedOff() { return posted; },
      start(ticket: string, ticketExpiresAtMs?: number, challengeExpiresAtMs?: number) {
        if (settled || blocked || posted) return;
        if (typeof ticket !== 'string' || !START_TICKET.test(ticket)) {
          settle({ status: 'failed', reason: 'missing-challenge' }, true);
          return;
        }
        started = true;
        if (ticketExpiresAtMs !== undefined && now() >= ticketExpiresAtMs) {
          settle({ status: 'failed', reason: 'ticket-expired' }, true);
          return;
        }
        // The wake channel and the retry timer arm only once a challenge is pending.
        // The legacy outcome channel is gone: no post from any page is ever trusted.
        const wake = createChannel(wakeChannelName);
        if (!wake) {
          settle({ status: 'failed', reason: 'unavailable' }, true);
          return;
        }
        channels.push(wake);
        wake.addEventListener('message', onChannelMessage);
        // r4 (M2): the 60 s bound armed at open only covers waiting for the ticket handoff.
        // Once the challenge is held, the ceremony is bounded by the challenge expiry
        // (fallback: the 300 s challenge TTL) — never closed inside the challenge lifetime.
        cancelTimeout?.();
        const deadlineMs = challengeExpiresAtMs ?? now() + STEP_UP_CHALLENGE_TTL_MS;
        // Clamp: a far-future expiry must arm the full wait, never overflow to an at-once timeout.
        cancelTimeout = schedule(Math.min(Math.max(0, deadlineMs - now()), 2_147_483_647), () => {
          cancelTimeout = undefined;
          settle({ status: 'timeout' }, true);
        });
        armRetry();
        // The ticket is held in memory only until the protected handoff: it is posted to our
        // popup exactly once, only after its checked ready beacon, and never put in a URL.
        pendingTicket = ticket;
        postTicketIfHeld();
      },
      pending() {
        if (settled || !posted || !(front || popupClosed())) return;
        pendingSinceClose += 1;
        if (pendingSinceClose > 1) reportDetached();
      },
      done() { return donePromise; },
      cancel() { onAbort(); },
    };
  }
}

function detach(channel: StepUpBroadcastChannel | null) {
  try { channel?.close(); } catch { /* ignore */ }
}

// A popup cut from this page by its provider reads as closed and cannot be closed from here:
// the message of the detached wait tells the person to start again.
function closeQuietly(popup: PopupWindow | null) {
  if (!popup) return;
  try {
    if (!popup.closed) popup.close();
  } catch { /* ignore */ }
}
