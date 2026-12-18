import { isDecimalStateGeneration, isRecoveryOp } from '../catalogue/conn-state.ts';

export const STEP_UP_CHANNEL_NAME_R3 = 'remote-step-up' as const;
export const STEP_UP_DONE_MESSAGE = 'remote-step-up-done' as const;
export const STEP_UP_READY_MESSAGE = 'remote-step-up-ready' as const;
export const STEP_UP_START_MESSAGE = 'remote-step-up-start' as const;
export const STEP_UP_BLANK_PATH = '/auth/step-up/blank' as const;
export const STEP_UP_START_PATH = '/auth/step-up/start' as const;
export const STEP_UP_POPUP_NAME = 'remote-step-up' as const;
export const STEP_UP_POPUP_FEATURES = 'popup=yes,width=480,height=640' as const;
export const STEP_UP_TIMEOUT_MS = 60_000;
// r4 §2.4: the acquire/recovery challenge lives 300 s; the 60 s bound above only covers
// waiting for the single-use ticket handoff.
export const STEP_UP_CHALLENGE_TTL_MS = 300_000;
export const STEP_UP_POLL_MS = 250;
export const STEP_UP_CLOSED_GRACE_MS = 250;
// §8.3: while a challenge is pending the opener also retries the acquire on a 2 s timer,
// in case BroadcastChannel is unavailable.
export const STEP_UP_RETRY_MS = 2_000;
export const STEP_UP_TICKET_TTL_MS = 60_000;

export type StepUpErrorCode =
  | 'step-up-required'
  | 'step-up-expired'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'acquire-challenge-expired';

// Minted server-side per browser connection on the first acquire of that connection.
// r3b: the startTicket is the only value the popup ever receives; purpose and targetId
// are derived by the server and never cross the wire to any client.
export interface StepUpChallenge {
  readonly acquireChallengeId: string;
  readonly startTicket: string;
  readonly ticketExpiresAtMs?: number;
  readonly expiresAtMs?: number;
}

const ACQUIRE_CHALLENGE_ID = /^[A-Za-z0-9_-]{22}$/;
const START_TICKET = /^[A-Za-z0-9_-]{22}$/;

/**
 * Reads the broker's acquire refusal. r3 carries the single-use startTicket; a refusal
 * without a valid ticket is dropped — there is no launcher fallback and no target on the wire.
 */
export function readStepUpChallenge(
  frame: {
    readonly acquireChallengeId?: unknown;
    readonly startTicket?: unknown;
    readonly ticketExpiresAtMs?: unknown;
    readonly expiresAtMs?: unknown;
  },
): StepUpChallenge | null {
  const acquireChallengeId = frame.acquireChallengeId;
  if (typeof acquireChallengeId !== 'string' || !ACQUIRE_CHALLENGE_ID.test(acquireChallengeId)) return null;
  const startTicket = frame.startTicket;
  if (typeof startTicket !== 'string' || !START_TICKET.test(startTicket)) return null;
  const expiresAtMs = readMs(frame.expiresAtMs);
  if (expiresAtMs === null) return null;
  const ticketExpiresAtMs = readMs(frame.ticketExpiresAtMs);
  if (ticketExpiresAtMs === null) return null;
  return {
    acquireChallengeId,
    startTicket,
    ...(ticketExpiresAtMs === undefined ? {} : { ticketExpiresAtMs }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  };
}

function readMs(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

export interface StepUpPending {
  readonly acquireChallengeId: string;
  readonly expiresAtMs: number;
}

/**
 * Reads a `step-up-pending` reply (§2.4 step 3): it must name a challenge and carry its expiry.
 * A frame without either is not a pending reply for any challenge.
 */
export function readStepUpPending(frame: {
  readonly acquireChallengeId?: unknown;
  readonly expiresAtMs?: unknown;
}): StepUpPending | null {
  const acquireChallengeId = frame.acquireChallengeId;
  if (typeof acquireChallengeId !== 'string' || !ACQUIRE_CHALLENGE_ID.test(acquireChallengeId)) return null;
  if (typeof frame.expiresAtMs !== 'number' || !Number.isSafeInteger(frame.expiresAtMs)) return null;
  return { acquireChallengeId, expiresAtMs: frame.expiresAtMs };
}

export interface RecoveryChallenge {
  readonly op: string;
  readonly recoveryChallengeId: string;
  readonly startTicket: string;
  readonly stateGeneration?: string;
  readonly ticketExpiresAtMs?: number;
  readonly expiresAtMs?: number;
}

// `ctl.recover.state`: the recovery challenge of §2.4, carrying the same single-use startTicket.
// `stateGeneration` stays a decimal string — never a JS number.
export function readRecoveryChallenge(frame: {
  readonly op?: unknown;
  readonly recoveryChallengeId?: unknown;
  readonly startTicket?: unknown;
  readonly stateGeneration?: unknown;
  readonly ticketExpiresAtMs?: unknown;
  readonly expiresAtMs?: unknown;
}): RecoveryChallenge | null {
  if (!isRecoveryOp(frame.op)) return null;
  const recoveryChallengeId = frame.recoveryChallengeId;
  if (typeof recoveryChallengeId !== 'string' || !ACQUIRE_CHALLENGE_ID.test(recoveryChallengeId)) return null;
  const startTicket = frame.startTicket;
  if (typeof startTicket !== 'string' || !START_TICKET.test(startTicket)) return null;
  const expiresAtMs = readMs(frame.expiresAtMs);
  if (expiresAtMs === null) return null;
  const ticketExpiresAtMs = readMs(frame.ticketExpiresAtMs);
  if (ticketExpiresAtMs === null) return null;
  if (frame.stateGeneration !== undefined && !isDecimalStateGeneration(frame.stateGeneration)) return null;
  return {
    op: frame.op,
    recoveryChallengeId,
    startTicket,
    ...(frame.stateGeneration === undefined ? {} : { stateGeneration: frame.stateGeneration as string }),
    ...(ticketExpiresAtMs === undefined ? {} : { ticketExpiresAtMs }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  };
}

export interface StepUpPopupHandle {
  readonly closed: boolean;
  close(): void;
}

export interface StepUpPopupWindow extends StepUpPopupHandle {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface StepUpDoneMessage {
  readonly type: typeof STEP_UP_DONE_MESSAGE;
}

export interface StepUpBroadcastChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

export type StepUpFailureReason =
  | 'missing-challenge'
  | 'popup-blocked'
  | 'handoff-failed'
  | 'ticket-expired'
  | 'channel-error'
  | 'unavailable';

export type StepUpFlowOutcome =
  | { readonly status: 'completed' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'popup-closed' }
  | { readonly status: 'timeout' }
  | { readonly status: 'failed'; readonly reason: StepUpFailureReason };

export interface StepUpCeremonyHandlers {
  /**
   * §8.3: called on every 2 s tick while the challenge is pending, so the caller re-sends
   * the plain acquire. A recovery ceremony passes no `onRetry`: its frozen endpoint is
   * paced by the server's `retryAfterMs`, never by the acquire ticker.
   */
  readonly onRetry?: () => void;
  /**
   * Called on the genuine done-page wake-up (BroadcastChannel), at most once per ceremony.
   * Recovery passes this to fire one immediate execution POST once the challenge is held;
   * the `retryAfterMs` timer stays the only other POST path. When absent, the wake-up
   * falls back to `onRetry` (the acquire behaviour: the wake-up re-sends the held retry).
   */
  readonly onWake?: () => void;
}

export interface StepUpCeremony {
  /** The blank popup opened synchronously in the click; null when the browser blocked it. */
  readonly popup: StepUpPopupWindow | null;
  /** True once the single-use ticket has been handed to the popup. */
  readonly started: boolean;
  /**
   * True once the single-use ticket has actually been posted to the popup (after its
   * checked ready beacon). A handed-off ticket may already be spent: only a fresh
   * acquire or `ctl.recover` mints a new one, never a re-hand of this ceremony.
   */
  readonly handedOff: boolean;
  /** Hands the ticket over exactly once, then erases the opener's copy. */
  start(ticket: string, ticketExpiresAtMs?: number, challengeExpiresAtMs?: number): void;
  /**
   * Reports a `step-up-pending` answer: the broker holds no proof yet. After a wake-up the
   * close of our popup reads as the done page's own, but the wake-up may come from another
   * tab. The second answer after the close settles `popup-closed`: it replies to an attempt
   * sent once the popup was gone, when a proof would already exist.
   */
  pending(): void;
  /** Resolves when the ceremony completes, fails, times out, or is cancelled. */
  done(): Promise<StepUpFlowOutcome>;
  cancel(): void;
}

/**
 * The opener side of the ceremony. `openCeremony` must be called from the user's click
 * handler: it opens the blank popup synchronously, before it returns and before any await.
 */
export interface StepUpClientPort {
  openCeremony(signal: AbortSignal, handlers?: StepUpCeremonyHandlers): StepUpCeremony;
}

export const STEP_UP_PROMPT_COPY = 'Confirme avec ta passkey pour prendre le contrôle';
export const STEP_UP_EXPIRED_PROMPT_COPY = 'Ta confirmation passkey a expiré. Confirme avec ta passkey pour prendre le contrôle';
export const STEP_UP_CONTINUE_LABEL = 'Continuer la vérification';
export const STEP_UP_CANCEL_LABEL = 'Annuler';

export const STEP_UP_BLANK_PENDING_COPY = 'Préparation de la confirmation passkey…';

export const stepUpMessages = {
  'step-up-required': STEP_UP_PROMPT_COPY,
  'step-up-expired': STEP_UP_EXPIRED_PROMPT_COPY,
  'step-up-target-mismatch': 'Cette confirmation passkey ne correspond pas à cette connexion. Recharge la page et réessaie.',
  'step-up-already-consumed': 'Cette confirmation passkey a déjà servi. Confirme à nouveau avec ta passkey.',
  'acquire-challenge-expired': 'Le délai de confirmation est dépassé pour cette prise de contrôle. Clique de nouveau sur « Take control ».',
  inProgress: 'Confirmation passkey en cours…',
  retrying: 'Confirmation reçue, prise de contrôle en cours…',
  // r4 (M2): non-terminal pending reply — the same challenge survives, nothing is consumed.
  pending: 'Confirmation en cours de vérification…',
  popupPending: STEP_UP_BLANK_PENDING_COPY,
  popupClosed: 'La fenêtre de confirmation a été fermée avant la fin. Réessaie.',
  popupBlocked: 'La fenêtre de confirmation a été bloquée par le navigateur. Autorise les popups puis clique sur « Continuer la vérification ».',
  timeout: 'La confirmation passkey a expiré. Réessaie.',
  handoffFailed: 'La fenêtre de confirmation n’a pas répondu. Ferme-la et clique sur « Continuer la vérification ».',
  ticketExpired: 'Le laissez-passer de confirmation a expiré. Clique de nouveau sur « Take control ».',
  channelError: 'La confirmation passkey a échoué ou a été annulée. Réessaie.',
  unavailable: 'Confirmation passkey indisponible dans ce navigateur.',
  noChallenge: 'Aucun défi de confirmation pour cette connexion. Relance la prise de contrôle.',
  restricted: 'Connexion restreinte : seules les confirmations 2FA sont servies.',
} as const;

const stepUpErrorCodes = new Set<string>([
  'step-up-required',
  'step-up-expired',
  'step-up-target-mismatch',
  'step-up-already-consumed',
  'acquire-challenge-expired',
]);

function normalizeStepUpCode(value: unknown): StepUpErrorCode | null {
  if (typeof value !== 'string') return null;
  const stripped = value.startsWith('refused-') ? value.slice('refused-'.length) : value;
  return stepUpErrorCodes.has(stripped) ? (stripped as StepUpErrorCode) : null;
}

export function classifyStepUpRefusal(frame: unknown): StepUpErrorCode | null {
  if (!frame || typeof frame !== 'object') return null;
  const record = frame as { state?: unknown; reason?: unknown; code?: unknown; error?: unknown };
  const fromDetail =
    normalizeStepUpCode(record.reason) ??
    normalizeStepUpCode(record.code) ??
    normalizeStepUpCode(record.error);
  const fromState = normalizeStepUpCode(record.state);
  if (fromDetail && (fromState !== null || record.state === 'refused-step-up-required')) {
    return fromDetail;
  }
  return fromState;
}

// r4 wake-up: no identifier, no trust, only proof that a ceremony may be finished.
export function isStepUpDoneMessage(value: unknown): value is StepUpDoneMessage {
  return Boolean(value) && typeof value === 'object' &&
    (value as Record<string, unknown>).type === STEP_UP_DONE_MESSAGE &&
    Object.keys(value as Record<string, unknown>).length === 1;
}

// Nothing the UI navigates to may carry a ticket, a challenge or a target: only these pages.
// The legacy outcome return page is gone: only the blank handoff page and the bare done
// wake-up remain.
export function isStepUpPagePath(pathname: string): boolean {
  return pathname === STEP_UP_BLANK_PATH || pathname === STEP_UP_START_PATH ||
    pathname === '/auth/step-up/done';
}
