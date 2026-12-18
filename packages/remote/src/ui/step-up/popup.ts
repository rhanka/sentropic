import {
  STEP_UP_READY_MESSAGE,
  STEP_UP_START_MESSAGE,
  STEP_UP_START_PATH,
  STEP_UP_TIMEOUT_MS,
} from './port.ts';

export interface StepUpPopupOptions {
  readonly origin?: string;
  readonly timeoutMs?: number;
  readonly opener?: unknown;
  readonly submit?: (ticket: string) => void;
  /** Overrides for tests: the page's own query string / fragment. */
  readonly search?: string;
  readonly hash?: string;
}

const START_TICKET = /^[A-Za-z0-9_-]{22}$/;

interface HandoffEvent {
  readonly origin: string;
  readonly source: unknown;
  readonly data: unknown;
}

const inertMessages = {
  noOpener: 'Cette fenêtre ne peut pas démarrer une confirmation passkey seule. Reviens à l’onglet Remote et clique sur la prise de contrôle.',
  unexpectedInput: 'Cette page n’accepte aucun paramètre. Reviens à l’onglet Remote et clique sur la prise de contrôle.',
  expired: 'Le délai de confirmation est dépassé. Ferme cette fenêtre et réessaie depuis l’onglet Remote.',
} as const;

/**
 * Popup side of the §2.4 handoff. Accepts exactly one message: same origin, source is our opener,
 * `remote-step-up-start`, and a 22-character base64url startTicket. Nothing else starts a ceremony,
 * and no query string, fragment or form field of this page can supply a ticket or a target.
 */
export function startStepUpPopup(options: StepUpPopupOptions = {}) {
  const origin = options.origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const opener = options.opener ?? (typeof window !== 'undefined' ? window.opener : null);
  const submit = options.submit ?? defaultSubmit;
  let consumed = false;

  // The blank page accepts no input: a query string or a fragment renders an inert refusal.
  const location = typeof window !== 'undefined' ? window.location : undefined;
  const search = options.search ?? location?.search ?? '';
  const hash = options.hash ?? location?.hash ?? '';
  if (search || hash) {
    renderInert(inertMessages.unexpectedInput);
    return { started: false as const, reason: 'unexpected-input' as const };
  }

  if (!opener) {
    renderInert(inertMessages.noOpener);
    return { started: false as const, reason: 'no-opener' as const };
  }

  let cancelTimeout: (() => void) | undefined;
  const timer = setTimeout(() => {
    if (consumed) return;
    renderInert(inertMessages.expired);
    closeSelf();
  }, options.timeoutMs ?? STEP_UP_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  cancelTimeout = () => clearTimeout(timer);

  const onMessage = (event: HandoffEvent) => {
    if (consumed) return;
    if (event.origin !== origin) return;
    if (event.source !== opener) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    const record = data as { t?: unknown; startTicket?: unknown };
    if (record.t !== STEP_UP_START_MESSAGE) return;
    if (typeof record.startTicket !== 'string' || !START_TICKET.test(record.startTicket)) return;
    consumed = true;
    cancelTimeout?.();
    window.removeEventListener('message', onMessage as (event: MessageEvent) => void);
    submit(record.startTicket);
  };
  window.addEventListener('message', onMessage as (event: MessageEvent) => void);

  const target = typeof window !== 'undefined' ? window.opener : opener;
  (target as { postMessage?: (message: unknown, targetOrigin: string) => void } | null)
    ?.postMessage?.({ t: STEP_UP_READY_MESSAGE }, origin);

  return { started: true as const };
}

// Top-level form navigation: fetch() cannot follow the cross-origin 303 to the issuer.
function defaultSubmit(ticket: string) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = STEP_UP_START_PATH;
  form.enctype = 'application/x-www-form-urlencoded';
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = 'startTicket';
  field.value = ticket;
  form.append(field);
  document.body.append(form);
  form.submit();
}

function renderInert(message: string) {
  if (typeof document === 'undefined') return;
  const status = document.getElementById('step-up-blank-status');
  if (status) status.textContent = message;
}

function closeSelf() {
  try { window.close(); } catch { /* ignore */ }
}

if (typeof document !== 'undefined' && document.getElementById('step-up-blank')) {
  startStepUpPopup();
}
