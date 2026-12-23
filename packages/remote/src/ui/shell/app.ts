import { enrollmentPage } from './enrollment.ts';
import { mountRemote } from '../catalogue/index.ts';
import type { ConnectionState, ConnState } from '../catalogue/index.ts';
import type { ConnectBrowser } from '../catalogue/transport.ts';
import { REQUEST_LIMIT_MS } from '../chat/reader.ts';
import {
  hasRestrictiveLatch,
  readRecoverySuccessBody,
  recoveryExecutePath,
} from '../catalogue/conn-state.ts';
import type { RecoveryOp } from '../catalogue/conn-state.ts';
import { action, confirmation } from '../session-controls/view.ts';
import { KILL_PATH, killFacts as factsOf, readKillResult } from '../session-controls/kill.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { createBrowserStepUpClient } from '../step-up/client.ts';
import type { RecoveryChallenge, StepUpCeremony, StepUpClientPort, StepUpFlowOutcome } from '../step-up/port.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { messages } from '../i18n/messages.ts';
import { localeOf, localizeTexts, preferredLocale, rememberLocale, setLabel, setText, shows, t } from '../i18n/text.ts';
import type { MountTerminal } from '../terminal/xterm.ts';

export interface RemoteShellSessionInfo {
  readonly userId: string;
  readonly email: string;
  readonly tenantId: string;
  readonly expiresAt: number;
  readonly siteSessionId?: string;
}

export interface BootstrapRemoteShellOptions {
  readonly fetchImpl?: typeof fetch;
  readonly connect?: ConnectBrowser;
  readonly terminal?: MountTerminal;
  readonly stopIfIncarnation?: StopIfIncarnation;
  readonly stepUp?: StepUpClientPort;
  readonly schedule?: (delayMs: number, callback: () => void) => () => void;
}

const defaultSchedule = (delayMs: number, callback: () => void) => {
  // Clamp like `systemClock`: a far-future `retryAfterMs` must wait, never overflow to an at-once fire.
  const timer = setTimeout(callback, Math.min(Math.max(0, delayMs), 2_147_483_647));
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

// r4 §2.4 recovery contract: HTTP 202 { code: 'step-up-pending', retryAfterMs } is non-terminal.
const RECOVERY_RETRY_DEFAULT_MS = 2_000;
// Floor for the 202 retry delay: a `retryAfterMs: 0` (or any sub-floor value) must not turn the
// poll into an immediate re-POST hammering an endpoint whose every call is a consumption attempt.
const RECOVERY_RETRY_FLOOR_MS = 1_000;
// After a server auth close the catalogue waits for `resumeReconnect()`: a transient probe
// failure re-probes on this bounded backoff, then only the manual Reconnect control re-probes.
export const AUTH_REPROBE_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000];

function isSessionInfo(value: unknown): value is RemoteShellSessionInfo {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.userId === 'string' && typeof item.email === 'string' &&
    typeof item.tenantId === 'string' && typeof item.expiresAt === 'number' &&
    (item.siteSessionId === undefined || typeof item.siteSessionId === 'string');
}

// One automatic login redirect per page load (per window): a probe outcome can never loop.
const loginRedirected = new WeakSet<object>();

function redirectToLogin(root: HTMLElement) {
  root.replaceChildren();
  const win = root.ownerDocument.defaultView;
  if (!win || loginRedirected.has(win)) return;
  loginRedirected.add(win);
  win.location.replace('/auth/login');
}

/**
 * `unauthenticated` only on a definite 401 from `/auth/session`; any network error, 5xx or
 * malformed answer is `unavailable` and must never trigger a login redirect: the server serves
 * the shell only to a verified owner session, so redirecting on a transient failure would loop.
 */
type SessionProbe =
  | { readonly kind: 'ok'; readonly session: RemoteShellSessionInfo }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'unavailable' };

async function probeSession(fetchFn: typeof fetch): Promise<SessionProbe> {
  try {
    const response = await fetchFn('/auth/session', { credentials: 'same-origin' });
    if (response.status === 401) return { kind: 'unauthenticated' };
    if (response.status === 200) {
      const payload: unknown = await response.json();
      if (isSessionInfo(payload)) return { kind: 'ok', session: payload };
    }
  } catch { /* transient: never redirect */ }
  return { kind: 'unavailable' };
}

const LATCHES = ['killed', 'quarantined', 'recoveryRequired'] as const;

const isTicketExpired = ({ ticketExpiresAtMs }: RecoveryChallenge) => ticketExpiresAtMs !== undefined && Date.now() >= ticketExpiresAtMs;

/** Why the site refused a recovery. Nothing was unlocked. */
function recoveryRefusal(code: unknown): MessageKey {
  if (code === undefined || code === 'audit-unavailable' || code === 'broker-generation-unconfirmed') return 'recover.recovery-unavailable';
  const key = `recover.${code}`;
  return Object.hasOwn(messages, key) ? key as MessageKey : 'recover.generic';
}

export async function bootstrapRemoteShell(
  root: HTMLElement,
  options: BootstrapRemoteShellOptions = {},
): Promise<{ dispose(): void }> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const doc = root.ownerDocument;
  let disposed = false;
  let mounted: { dispose(): void } | undefined;
  const settle = (probe: SessionProbe, focusRetry = false) => {
    if (disposed) return;
    if (probe.kind === 'ok') {
      mounted = mountRemoteShell(root, probe.session, fetchFn, options);
      return;
    }
    if (probe.kind === 'unauthenticated') {
      redirectToLogin(root);
      return;
    }
    // Transient failure: inert message plus a manual re-probe, never an automatic redirect.
    const container = Object.assign(doc.createElement('main'), { className: 'st-appShell' });
    const card = Object.assign(doc.createElement('section'), { className: 'st-empty-state' });
    const message = doc.createElement('p');
    setText(message, 'session.unavailable');
    message.setAttribute('role', 'alert');
    card.append(message);
    const retry = action(card, 'session.retry', () => {
      retry.disabled = true;
      void probeSession(fetchFn).then((next) => settle(next, true));
    });
    container.append(card);
    root.replaceChildren(container);
    if (focusRetry) retry.focus();
  };
  settle(await probeSession(fetchFn));
  return {
    dispose() {
      disposed = true;
      if (mounted) mounted.dispose();
      else root.replaceChildren();
    },
  };
}

function mountRemoteShell(
  root: HTMLElement,
  session: RemoteShellSessionInfo,
  fetchFn: typeof fetch,
  options: BootstrapRemoteShellOptions,
): { dispose(): void } {
  const doc = root.ownerDocument;
  const container = Object.assign(doc.createElement('div'), { className: 'st-appShell st-appShell--workspace' });
  container.dataset.panelCollapse = 'accordion';
  const chrome = Object.assign(doc.createElement('div'), { className: 'st-appShell__topChrome' });
  const header = Object.assign(doc.createElement('header'), { className: 'st-appChrome st-appChrome__header st-appHeader' });
  const bar = Object.assign(doc.createElement('div'), { className: 'st-appHeader__bar' });
  const logo = Object.assign(doc.createElement('img'), {
    className: 'st-appChrome__brandMark', src: '/assets/SENT-logo-squared.svg', alt: '',
  });
  const identity = Object.assign(doc.createElement('span'), { className: 'st-appChrome__brand' });
  const brand = Object.assign(doc.createElement('span'), { className: 'st-appChrome__brandCopy' });
  brand.append(
    Object.assign(doc.createElement('strong'), { className: 'st-appChrome__brandName', textContent: 'Sentropic' }),
    Object.assign(doc.createElement('span'), { className: 'st-appChrome__brandProduct', textContent: 'Remote' }),
  );
  identity.append(logo, brand);
  const tools = Object.assign(doc.createElement('div'), { className: 'st-appHeader__actions' });
  const language = Object.assign(doc.createElement('select'), { className: 'st-languageToggle__select' });
  for (const code of ['en', 'fr']) {
    language.append(Object.assign(doc.createElement('option'), { value: code, textContent: code.toUpperCase() }));
  }
  language.value = localeOf(doc);
  const actions = Object.assign(doc.createElement('div'), { id: 'account-actions' });
  const account = Object.assign(doc.createElement('span'), { className: 'st-identityMenu__meta' });
  account.append(
    Object.assign(doc.createElement('strong'), { className: 'st-identityMenu__name', textContent: session.email }),
    Object.assign(doc.createElement('span'), { className: 'st-identityMenu__email', textContent: session.tenantId }),
  );
  account.title = session.email;
  const pulse = Object.assign(doc.createElement('span'), { className: 'st-badge st-badge--neutral' });
  pulse.setAttribute('role', 'status');
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  // Latch banners (killed / quarantined / recovery-required) and the recovery dialog live here.
  const latchBanner = Object.assign(doc.createElement('section'), { className: 'st-card remote-latch-banner' });
  latchBanner.hidden = true;
  // The three kill facts (fenced / persisted / workstationAcked) render separately.
  const killFacts = Object.assign(doc.createElement('div'), { className: 'st-card remote-kill-facts' });
  killFacts.hidden = true;
  // Every step of a recovery, next to the lock it lifts: in progress, lifted, or why not.
  const notice = Object.assign(doc.createElement('section'), { className: 'st-alert', hidden: true });
  const noticeText = Object.assign(doc.createElement('p'), { className: 'st-alert__message' });
  noticeText.setAttribute('role', 'status');
  const noticeActions = Object.assign(doc.createElement('div'), { className: 'st-alert__actions' });
  notice.append(noticeText, noticeActions);
  let noticeKey: MessageKey | undefined;
  let noticeLifted = false;
  function tell(keys: MessageKey | readonly MessageKey[], tone: 'info' | 'success' | 'error' = 'info', next?: boolean | 'reconnect') {
    noticeKey = typeof keys === 'string' ? keys : keys.at(-1);
    noticeLifted = false;
    notice.className = 'st-alert st-alert--' + tone;
    notice.hidden = false;
    if (noticeText.textContent !== t(doc, keys)) setText(noticeText, keys);
    recoveryRestart.hidden = next !== true;
    recoveryReconnect.hidden = next !== 'reconnect';
  }
  const workspace = doc.createElement('div');
  const utility = Object.assign(doc.createElement('div'), { className: 'st-appHeader__burger' });
  utility.append(tools);
  bar.append(identity, utility);
  header.append(bar);
  chrome.append(header);
  tools.append(language);
  const menu = action(tools, { text: '☰' }, () => setDrawer(actions.hidden));
  menu.className = 'st-appChrome__burgerTrigger';
  menu.setAttribute('aria-controls', actions.id);
  function setDrawer(expanded: boolean) {
    menu.setAttribute('aria-expanded', String(expanded));
    actions.hidden = !expanded;
  }
  const compact = doc.defaultView?.matchMedia('(max-width: 768px)');
  function placeActions() {
    actions.className = compact?.matches ? 'st-appChrome__drawer' : 'st-appHeader__actions';
    if (compact?.matches) {
      actions.prepend(account);
      header.append(actions);
    } else {
      // Let the DS identity text truncate before either action leaves the viewport.
      bar.append(account, actions);
    }
    setDrawer(!compact?.matches);
  }
  placeActions();
  compact?.addEventListener('change', placeActions);
  header.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && compact?.matches && !actions.hidden) {
      setDrawer(false);
      menu.focus();
    }
  });
  // mountRemote supplies the AppShell body, including the main-panel slot.
  container.append(chrome);
  root.replaceChildren(container);

  let disposed = false;
  let signedOut = false;
  let probeSeq = 0;
  let authReprobeCancel: (() => void) | undefined;
  let enrollment: ReturnType<typeof enrollmentPage> | undefined;
  let remote: ReturnType<typeof mountRemote> | undefined;
  let connHint: ConnState | undefined;
  const stopTexts = ['stop.fenced', 'stop.unconfirmed', 'stop.noAnswer', 'stop.notSent', 'stop.signedOut'] as const;
  // Recovery ceremony state: one pending recovery per connection, cleared by any restrictive latch.
  let recoveryRequest: AbortController | undefined;
  let recoveryCeremony: StepUpCeremony | undefined;
  let recoveryChallenge: RecoveryChallenge | undefined;
  let currentRecoveryOp: RecoveryOp | undefined;
  let recoveryPollStarted = false;
  // The popup reads as closed after the handoff: the poll goes on, and the lock's button starts over.
  let recoveryDetached = false;
  let recoveryLift = false;
  // r4 (M2): one scheduled recovery poll per pending challenge; cancelled on any terminal
  // answer, connection loss or restrictive transition.
  let recoveryPollCancel: (() => void) | undefined;
  // Single-flight guard for the frozen execution POST: a wake-up arriving while a poll
  // is in flight is dropped (like the acquire `waiting` guard), never doubled.
  let recoveryFetchInFlight = false;
  const schedule = options.schedule ?? defaultSchedule;

  function cancelAuthReprobe() {
    authReprobeCancel?.();
    authReprobeCancel = undefined;
  }
  function reprobeSession(authClose: boolean, attempt: number) {
    const seq = ++probeSeq;
    void probeSession(fetchFn).then((probe) => {
      if (disposed || signedOut) return;
      if (probe.kind === 'unauthenticated') {
        endSession();
        return;
      }
      if (probe.kind === 'unavailable') {
        // Transient: keep the session and never redirect. After an auth close nothing else
        // reconnects, so re-probe on a bounded backoff; past it, manual Reconnect only.
        setText(status, 'session.unavailable');
        if (authClose && seq === probeSeq && attempt < AUTH_REPROBE_DELAYS_MS.length) {
          authReprobeCancel = schedule(AUTH_REPROBE_DELAYS_MS[attempt], () => {
            authReprobeCancel = undefined;
            reprobeSession(true, attempt + 1);
          });
        }
        return;
      }
      if (authClose && seq === probeSeq) {
        if (shows(status, 'session.unavailable')) status.textContent = '';
        remote?.resumeReconnect();
      }
    });
  }

  function endSession() {
    if (disposed || signedOut) return;
    signedOut = true;
    compact?.removeEventListener('change', placeActions);
    cancelAuthReprobe();
    closeReviews();
    cancelRecovery();
    enrollment?.dispose();
    remote?.dispose();
    remote = undefined;
    redirectToLogin(root);
  }
  const stopAll = action(actions, 'stop.all', () => {
    if (compact?.matches) setDrawer(false);
    closeReviews();
    killConfirm.show('stop.explain');
  }, 'danger');
  const signOut = action(actions, 'account.signOut', () => {
    signOut.disabled = true;
    status.textContent = '';
    void fetchFn('/auth/logout', { method: 'POST', credentials: 'same-origin' }).then((res) => {
      if (disposed || signedOut) return;
      if (!res.ok) {
        signOut.disabled = false;
        setText(status, 'account.signOutFailed');
        return;
      }
      endSession();
    }, () => {
      if (disposed || signedOut) return;
      signOut.disabled = false;
      setText(status, 'account.signOutFailed');
    });
  });
  let connectionState: ConnectionState | 'stopped' = 'connecting';
  function updateBadge(next: typeof connectionState) {
    connectionState = next;
    setText(pulse, `link.${next}`);
    pulse.className = 'st-badge st-badge--' + (next === 'live' ? 'success' : 'neutral');
  }
  setLabel(language, 'language.label');
  setLabel(menu, 'account.menu');
  updateBadge(connectionState);
  language.addEventListener('change', () => {
    doc.documentElement.lang = language.value;
    rememberLocale(doc.defaultView, localeOf(doc));
    enrollment?.localize();
    remote?.localize();
    localizeTexts(container);
  });
  // Two reviews, so that no choice goes from one to the other. While one is open, the page behind
  // takes no key: neither the terminal nor the chat.
  let reviewing = false;
  const reviewed = {
    onToggle(open: boolean) {
      reviewing = open;
      workspace.inert = open;
      remote?.visibilityChanged();
    },
  };
  const killConfirm = confirmation(chrome, 'stop.confirm', 'stop.cancel', () => { void stopEverything(killConfirm.dangerChecked()); }, undefined, {
    ...reviewed, danger: { caption: 'stop.revokeKey', effect: 'stop.revokeEffect', confirm: 'stop.confirmRevoke' },
  });
  const revokeConfirm = confirmation(chrome, 'stop.confirmRevoke', 'stop.cancel', () => { void stopEverything(true); }, undefined, reviewed);
  function closeReviews() {
    killConfirm.hide();
    revokeConfirm.hide();
  }
  // The person was about to stop the site, and something else closes the review.
  function dropReview() {
    if (!reviewing) return;
    closeReviews();
    setText(status, 'stop.notSent');
  }
  function clearStopText() {
    if (stopTexts.some((key) => shows(status, key))) status.textContent = '';
  }

  // The header and the two buttons of the recovery card send the same request: one at a time,
  // until its answer is on screen. Never longer: after a recovery, the site must stop again.
  let stopping = false;
  let siteRead = 0;
  let liftedStops = 0;
  let stopChoices: HTMLButtonElement[] = [];
  let recoveryChoices: HTMLButtonElement[] = [];
  let live = false;
  function holdStops(held: boolean) {
    stopping = held;
    for (const choice of [stopAll, ...stopChoices]) choice.disabled = held;
    // No recovery starts while a stop is sent: their two answers would contradict each other.
    // The recovery controls also stay disabled while recoveryAvailable is false (e.g. during the
    // predecessor barrier). The hint never authorizes anything; the server re-checks anyway.
    for (const choice of recoveryChoices) choice.disabled = held || !(connHint?.recoveryAvailable ?? true);
    recoveryFallback.disabled = held;
    recoveryRestart.disabled = held || !live;
  }

  async function stopEverything(revokeKey: boolean): Promise<void> {
    if (stopping) return;
    holdStops(true);
    closeReviews();
    clearStopText();
    const lifted = liftedStops;
    // An emergency stop never waits for ever: past the limit it can be sent again. A second stop
    // only sets the same locks again, and a late answer to this one is ignored.
    const request = new AbortController();
    const cancelLimit = schedule(REQUEST_LIMIT_MS, () => {
      request.abort();
      if (disposed || signedOut) return;
      setText(status, 'stop.noAnswer');
      holdStops(false);
    });
    try {
      const res = await fetchFn(KILL_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revokeKey }),
        signal: request.signal,
      });
      const result = res.ok ? readKillResult(await res.json().catch(() => null)) : null;
      if (disposed || signedOut || request.signal.aborted) return;
      // Only a clear answer says what happened: anything else may still have stopped the site.
      if (!result) { setText(status, res.status === 401 ? 'stop.signedOut' : 'stop.unconfirmed'); return; }
      // A lock lifted while the answer was read: the locks on screen are newer than these facts.
      if (lifted !== liftedStops) return;
      // fenced / persisted / workstationAcked are three distinct facts: render them separately.
      renderKillFacts(result, revokeKey);
      updateBadge('stopped');
      // r4 three stop facts: the status line is derived from the facts only.
      setText(status, factsOf(result));
    } catch {
      if (!disposed && !signedOut && !request.signal.aborted) setText(status, 'stop.unconfirmed');
    } finally {
      cancelLimit();
      if (!request.signal.aborted) holdStops(false);
    }
  }

  function renderKillFacts(result: ReturnType<typeof readKillResult>, revokeKey: boolean) {
    killFacts.replaceChildren();
    if (!result) { killFacts.hidden = true; return; }
    killFacts.append(...factsOf(result).map((fact) => line(fact)));
    // The answer has no fact about the key: only the request is certain.
    if (revokeKey) killFacts.append(line('stop.keyRequested'));
    if (!result.persisted) {
      const danger = line('lock.notPersisted');
      danger.className = 'st-field__error';
      killFacts.append(danger);
    }
    killFacts.hidden = false;
  }

  // The success text follows the locks on screen, never the answer alone.
  function tellLifted() {
    const lifted = recoveryTarget();
    const left = LATCHES.filter((latch) => connHint?.latches[latch]);
    // Name the locks: "one of two" says neither what was opened nor what is next.
    tell(left.length === 0 ? 'recover.done'
      : [`recover.cleared.${lifted}` as const, ...left.filter((latch) => latch !== lifted).map((latch) => `recover.left.${latch}` as const)], 'success');
    noticeLifted = true;
  }

  // Renders the latch set of `conn.state` (display hint only, zero trust). r4: every effective
  // latch is listed separately, and the predecessor-barrier hint gets its own distinct state.
  function renderConnState(hint: ConnState) {
    const before = connHint?.latches;
    if (before && ((before.killed && !hint.latches.killed) || (hasRestrictiveLatch(before) && !hasRestrictiveLatch(hint.latches)))) {
      liftedStops += 1;
      killFacts.hidden = true;
      killFacts.replaceChildren();
      clearStopText();
    }
    connHint = hint;
    if (!notice.hidden && noticeLifted) tellLifted();
    latchBanner.replaceChildren();
    stopChoices = [];
    recoveryChoices = [];
    const latches = hint.latches;
    const anyLatch = hasRestrictiveLatch(latches);
    if (!anyLatch && hint.persisted && !hint.brokerFencePending) {
      latchBanner.hidden = true;
      if (!recoveryRequest && !notice.classList.contains('st-alert--success')) notice.hidden = true;
      return;
    }
    latchBanner.hidden = false;
    if (latches.killed) latchBanner.append(line('lock.killed'), recoveryButton('reactivate'));
    if (latches.quarantined) latchBanner.append(line('lock.quarantined'), recoveryButton('unquarantine'));
    if (latches.recoveryRequired) {
      latchBanner.append(line('lock.recoveryRequired'));
      latchBanner.append(recoveryButton('resume-after-unclean'));
      const keep = action(latchBanner, 'lock.keepStopped', () => { void stopEverything(false); });
      latchBanner.append(line('lock.keepStoppedHelp'));
      const revoke = action(latchBanner, 'lock.revokeKey', () => {
        closeReviews();
        revokeConfirm.show(['stop.explain', 'stop.revokeEffect']);
      });
      latchBanner.append(line('lock.revokeKeyHelp'));
      stopChoices = [keep, revoke];
    }
    holdStops(stopping);
    // r4 §4.3.9: distinct « waiting for the previous broker authority to expire » state while the
    // predecessor-fencing barrier has not completed. Display hint, not client-side authorization.
    if (hint.brokerFencePending) {
      latchBanner.append(line('lock.barrier'));
      if (!hint.recoveryAvailable) latchBanner.append(line('recover.barrier'));
    }
    if (!hint.persisted) {
      const danger = line('lock.notPersisted');
      danger.className = 'st-field__error';
      latchBanner.append(danger);
    }
    if (hint.mode === 'restricted') latchBanner.append(line('lock.restricted'));
  }

  function line(key: MessageKey): HTMLElement {
    const p = doc.createElement('p');
    setText(p, key);
    return p;
  }

  function recoveryButton(op: RecoveryOp): HTMLButtonElement {
    const buttonEl = action(latchBanner, `recover.${op}`, () => { startRecovery(op); });
    setLabel(buttonEl, 'recover.passkey', 'title');
    recoveryChoices.push(buttonEl);
    return buttonEl;
  }

  // One place resetting the poll chain for every recovery ending: a stale flag, timer
  // or in-flight mark must never leak into the next attempt (R2-MINOR-2). Only the
  // current (or no) request owns the chain: a late answer for a superseded request must
  // not touch the new attempt's state.
  function resetRecoveryPoll(request: AbortController) {
    if (recoveryRequest !== undefined && recoveryRequest !== request) return;
    recoveryPollCancel?.();
    recoveryPollCancel = undefined;
    recoveryPollStarted = false;
    recoveryFetchInFlight = false;
  }

  function cancelRecovery() {
    const request = recoveryRequest;
    recoveryLift = false;
    recoveryRequest = undefined;
    recoveryCeremony = undefined;
    recoveryChallenge = undefined;
    recoveryFallback.hidden = true;
    if (request) resetRecoveryPoll(request);
    else {
      recoveryPollCancel?.();
      recoveryPollCancel = undefined;
      recoveryPollStarted = false;
      recoveryFetchInFlight = false;
    }
    request?.abort();
  }

  function finishRecovery(request: AbortController) {
    // A late answer for a superseded request must not touch the new attempt's poll
    // chain or fallback: only aborting the old signal below is always safe.
    if (recoveryRequest === undefined || recoveryRequest === request) {
      resetRecoveryPoll(request);
      recoveryFallback.hidden = true;
      if (recoveryRequest === request) {
        recoveryLift = false;
        recoveryRequest = undefined;
        recoveryChallenge = undefined;
        recoveryCeremony = undefined;
      }
    }
    // Release the ceremony timers now that the endpoint has answered terminally: the
    // abort settles the client ceremony as cancelled, which `onRecoveryCeremonyDone`
    // ignores once the request is cleared above.
    if (!request.signal.aborted) request.abort();
  }

  // The recovery path is explicit 2FA: same blank popup + start ticket + /auth/step-up/start,
  // then the frozen endpoint. A recovery never retries an acquire and never restores a grant.
  function startRecovery(op: RecoveryOp) {
    if (disposed || signedOut || stopping || (recoveryRequest && !recoveryDetached)) return;
    // r4 display hint: while recoveryAvailable is false (predecessor barrier pending) no
    // recovery ceremony starts. The server independently refuses with recovery-unavailable.
    if (connHint && !connHint.recoveryAvailable) {
      tell('recover.barrier', 'error');
      return;
    }
    dropReview();
    // A previous ceremony ending may have left a stale poll flag behind: reset the
    // chain so this attempt's own poll starts (R2-MINOR-2). The only attempt that can still
    // run here is a detached one, which this gesture replaces.
    cancelRecovery();
    recoveryDetached = false;
    const request = new AbortController();
    recoveryRequest = request;
    currentRecoveryOp = op;
    recoveryChallenge = undefined;
    recoveryFallback.hidden = true;
    tell(confirming('stepUp.inProgress'));
    // The blank popup opens synchronously inside this click, before any await and before
    // ctl.recover leaves the tab. The wake-up is an execution accelerator: an immediate
    // execution POST once the challenge is held. The 2 s acquire tick never drives
    // recovery, so the endpoint's `retryAfterMs` paces the poll (R2-MINOR-1).
    recoveryCeremony = openRecoveryCeremony(request);
    const ceremony = recoveryCeremony;
    void ceremony.done().then((outcome) => onRecoveryCeremonyDone(request, ceremony, op, outcome));
    if (recoveryCeremony.popup === null) {
      tell(confirming('stepUp.popupBlocked'), 'error');
    }
    if (!remote?.requestRecovery(op)) {
      cancelRecovery();
      tell(confirming('recover.connection-lost'), 'error', true);
    }
  }

  // The button that was pressed is out of sight behind the passkey window, and « Start again »
  // does not say what it starts.
  function confirming(key: MessageKey): readonly MessageKey[] {
    return [`recover.now.${currentRecoveryOp ?? 'reactivate'}` as const, key];
  }

  function recoveryTarget(): typeof LATCHES[number] {
    return currentRecoveryOp === 'unquarantine' ? 'quarantined'
      : currentRecoveryOp === 'reactivate' ? 'killed' : 'recoveryRequired';
  }

  // The `conn.state` of our own success, published before the answer: the lock this recovery
  // lifts is gone and no other one was set.
  function isRecoveryLift({ latches: before }: ConnState, { latches: after }: ConnState): boolean {
    const target = recoveryTarget();
    return recoveryRequest !== undefined && before[target] && !after[target] &&
      LATCHES.every((latch) => before[latch] || !after[latch]);
  }

  function openRecoveryCeremony(request: AbortController): StepUpCeremony {
    return stepUp.openCeremony(request.signal, {
      onWake: () => accelerateRecoveryPoll(request),
      onDetached() {
        if (recoveryRequest !== request) return;
        recoveryDetached = true;
        tell(confirming('stepUp.detached'), 'info', true);
      },
    });
  }

  // One persistent second-gesture button, rendered outside the replaced banner children so a
  // conn.state re-render never wipes it. The gesture reopens a fresh popup with the held
  // ticket — it never mints a second challenge.
  const recoveryFallback = action(noticeActions, 'stepUp.continue', () => { reopenRecovery(); }, 'primary');
  const recoveryRestart = action(noticeActions, 'recover.restart', () => { if (currentRecoveryOp) startRecovery(currentRecoveryOp); }, 'primary');
  // The answer is unknown: a new connection brings the live state, which tells the truth.
  const recoveryReconnect = action(noticeActions, 'link.reconnect', () => { notice.hidden = true; remote?.reconnect(); }, 'primary');
  recoveryRestart.hidden = true;
  recoveryReconnect.hidden = true;
  recoveryFallback.hidden = true;

  // Without a live ticket, « Continue » would do nothing.
  function offerRecoveryFallback() {
    if (disposed || signedOut) return;
    recoveryFallback.hidden = !recoveryChallenge || isTicketExpired(recoveryChallenge);
  }

  function onRecoverRefused(reason = 'recovery-unavailable') {
    if (disposed || signedOut || !recoveryRequest) return;
    cancelRecovery();
    tell(confirming(recoveryRefusal(reason)), 'error', true);
  }

  function reopenRecovery() {
    const request = recoveryRequest;
    const challenge = recoveryChallenge;
    if (disposed || signedOut || !request || !challenge || request.signal.aborted) return;
    recoveryFallback.hidden = true;
    tell(confirming('stepUp.inProgress'));
    // A fresh blank popup, opened synchronously inside this second click gesture.
    const ceremony = openRecoveryCeremony(request);
    recoveryCeremony = ceremony;
    void ceremony.done().then((outcome) => onRecoveryCeremonyDone(request, ceremony, currentRecoveryOp ?? 'reactivate', outcome));
    if (ceremony.popup === null) {
      tell(confirming('stepUp.popupBlocked'), 'error');
      offerRecoveryFallback();
      return;
    }
    if (!ceremony.started) ceremony.start(challenge.startTicket, challenge.ticketExpiresAtMs, challenge.expiresAtMs);
  }

  function onRecoverChallenge(challenge: RecoveryChallenge) {
    if (disposed || signedOut || !recoveryRequest) return;
    recoveryChallenge = challenge;
    if (recoveryCeremony && recoveryCeremony.popup && !recoveryCeremony.started) {
      recoveryCeremony.start(challenge.startTicket, challenge.ticketExpiresAtMs, challenge.expiresAtMs);
      tell(confirming('stepUp.inProgress'));
    } else if (recoveryCeremony && recoveryCeremony.popup === null) {
      offerRecoveryFallback();
    }
    // r4 (M1/M2): the frozen execution endpoint is polled as soon as the challenge is held —
    // independent of the untrusted BroadcastChannel wake-up, which stays an accelerator only.
    // The first POST may already answer 202 step-up-pending.
    startRecoveryPoll(recoveryRequest, currentRecoveryOp ?? 'reactivate');
  }

  function startRecoveryPoll(request: AbortController, op: RecoveryOp) {
    if (disposed || signedOut || recoveryRequest !== request || recoveryPollStarted) return;
    recoveryPollStarted = true;
    void executeRecovery(op, request);
  }

  // Wake-up accelerator: once the challenge is held, a done-page wake-up fires an
  // immediate execution POST instead of waiting for the `retryAfterMs` timer. A wake-up
  // before the challenge, during an in-flight POST, or after the poll chain stopped is
  // dropped — the poll loop is the only POST path.
  function accelerateRecoveryPoll(request: AbortController) {
    if (disposed || signedOut || recoveryRequest !== request || !recoveryPollStarted) return;
    if (recoveryFetchInFlight) return;
    recoveryPollCancel?.();
    recoveryPollCancel = undefined;
    void executeRecovery(currentRecoveryOp ?? 'reactivate', request);
  }

  function onRecoveryCeremonyDone(request: AbortController, ceremony: StepUpCeremony, op: RecoveryOp, outcome: StepUpFlowOutcome) {
    if (recoveryRequest !== request) return;
    if (outcome.status === 'completed') {
      // The wake-up never settles a ceremony; the poll started when the challenge was held.
      startRecoveryPoll(request, op);
      return;
    }
    if (outcome.status === 'failed' && outcome.reason === 'popup-blocked') {
      // Blocked popup: hold the request and the challenge so the late ctl.recover.state is
      // kept; the persistent second-gesture button reopens a popup with the held ticket.
      tell(confirming('stepUp.popupBlocked'), 'error');
      offerRecoveryFallback();
      return;
    }
    // MAJOR-1: a handed-off single-use ticket may already be spent by the popup's POST.
    // Never re-hand it: drop the held challenge and keep the fallback hidden until a
    // fresh `ctl.recover` mints a new ticket. The never-posted cases (blocked popup,
    // beacon never arrived) keep the current fallback above.
    if (ceremony.handedOff) {
      recoveryChallenge = undefined;
      recoveryFallback.hidden = true;
    }
    if (recoveryRequest === request) recoveryRequest = undefined;
    // Every ceremony ending (timeout, close, handoff failure, terminal refusal) resets
    // the poll chain in the same place the request is cleared — otherwise a stuck
    // `recoveryPollStarted` or a leaked `retryAfterMs` timer breaks the next attempt's
    // own poll (R2-MINOR-2). A scheduled poll firing into the new attempt can no longer
    // erase its cancel handle either.
    resetRecoveryPoll(request);
    if (disposed || signedOut || request.signal.aborted) return;
    if (outcome.status === 'cancelled') {
      recoveryChallenge = undefined;
      notice.hidden = true;
      return;
    }
    // The ticket was there, and the window never took it.
    const noAnswer = outcome.status === 'timeout' && !ceremony.handedOff && recoveryChallenge !== undefined;
    const message: MessageKey = noAnswer ? 'recover.noAnswer' : outcome.status === 'failed'
      ? (outcome.reason === 'handoff-failed' ? 'recover.noAnswer' : outcome.reason === 'ticket-expired' ? 'stepUp.ticketExpired'
        : outcome.reason === 'unavailable' ? 'stepUp.unavailable'
        : 'stepUp.channelError')
      : outcome.status === 'timeout' ? 'stepUp.timeout'
      : 'stepUp.popupClosed';
    tell(confirming(message), 'error', true);
  }

  // Executes on the frozen endpoint with the challenge id only; the op comes from the stored
  // challenge, never from the request. No acquire is ever sent afterwards.
  // r4 (M1/M2): the endpoint is polled only while the same challenge remains pending; HTTP 202
  // step-up-pending is non-terminal and retains the challenge; a terminal refusal, expiry or
  // connection loss stops the polling.
  async function executeRecovery(op: RecoveryOp, request: AbortController) {
    const challenge = recoveryChallenge;
    if (!challenge) return;
    const path = recoveryExecutePath(op);
    const stillPending = () =>
      !disposed && !signedOut && !request.signal.aborted &&
      recoveryRequest === request && recoveryChallenge === challenge;
    const poll = async (): Promise<void> => {
      recoveryPollCancel = undefined;
      if (!stillPending()) return;
      // Single-flight with the wake-up accelerator: a wake-up racing an in-flight POST
      // is dropped here. The flag stays held through the body read and the scheduling
      // decision below — releasing it as soon as the POST answers lets a racing call
      // start a second POST whose chain overwrites this one's cancel handle.
      if (recoveryFetchInFlight) return;
      recoveryFetchInFlight = true;
      let res: Response;
      try {
        res = await fetchFn(path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recoveryChallengeId: challenge.recoveryChallengeId }),
          signal: request.signal,
        });
      } catch {
        // A superseded request already had its chain reset by whoever cleared it: only
        // state that is still ours may be touched here.
        if (recoveryRequest !== request) return;
        recoveryFetchInFlight = false;
        // r4: a network failure is reported independently of finishing the request — the
        // status must not stay on the pending text forever.
        tell(confirming('recover.unconfirmed'), 'error', 'reconnect');
        finishRecovery(request);
        return;
      }
      if (!stillPending()) return;
      if (res.status === 202) {
        // Non-terminal only as `202 { code: 'step-up-pending', retryAfterMs }`: any other body
        // is not a pending reply. The delay is clamped to a sane floor and the loop stops at
        // the challenge expiry — every call is a consumption attempt.
        const payload: unknown = await res.json().catch(() => null);
        // The request may have been superseded while the body was read: only the
        // current attempt may schedule the next poll.
        if (recoveryRequest !== request) return;
        const code = payload && typeof payload === 'object' ? (payload as { code?: unknown }).code : undefined;
        if (code !== 'step-up-pending') {
          tell(confirming('recover.unconfirmed'), 'error', 'reconnect');
          finishRecovery(request);
          return;
        }
        const blocked = recoveryCeremony?.popup === null;
        if (blocked && isTicketExpired(challenge)) {
          tell(confirming('stepUp.ticketExpired'), 'error', true);
          finishRecovery(request);
          return;
        }
        if (challenge.expiresAtMs !== undefined && Date.now() >= challenge.expiresAtMs) {
          tell(confirming('stepUp.acquire-challenge-expired'), 'error', true);
          finishRecovery(request);
          return;
        }
        const retryAfterMs = payload && typeof payload === 'object' &&
          Number.isSafeInteger((payload as { retryAfterMs?: unknown }).retryAfterMs)
          ? (payload as { retryAfterMs: number }).retryAfterMs
          : RECOVERY_RETRY_DEFAULT_MS;
        // The help of a blocked window stays until the person has opened it.
        if (!blocked) tell(confirming(recoveryDetached ? 'stepUp.detached' : 'stepUp.pending'), 'info', recoveryDetached);
        recoveryPollCancel = schedule(Math.max(RECOVERY_RETRY_FLOOR_MS, retryAfterMs), () => { void poll(); });
        // Released only once the next poll is scheduled: the wake-up accelerator stays
        // dropped until then instead of doubling the POST.
        recoveryFetchInFlight = false;
        recoveryCeremony?.pending();
        return;
      }
      // Terminal answers: the body is read and validated BEFORE `finishRecovery` aborts
      // the fetch signal (R2-MAJOR-1). A response body stays bound to its signal, so
      // aborting first rejects the read and turns every success into generic failure —
      // including every distinct terminal copy below.
      if (res.status === 200) {
        // 200 { control, latches, stateGeneration }: exactly one latch cleared; conn.state will follow.
        // The previous control grant is never restored: taking control needs its own ceremony.
        // The body uses the r4 latch array; an unparseable body is not a confirmed success.
        const success = readRecoverySuccessBody(await res.json().catch(() => null));
        // A superseded request must neither report nor reset the new attempt's state.
        if (recoveryRequest !== request) return;
        // `finishRecovery` releases the single-flight flag and aborts the signal only now.
        finishRecovery(request);
        if (!success) {
          tell(confirming('recover.unconfirmed'), 'error', 'reconnect');
          return;
        }
        // The answer is enough to close the card: do not wait for the `conn.state` it triggers.
        // Only an answer proven newer than the state on screen replaces it: a stop sent since
        // the unlock must stay. Without that proof, the next `conn.state` closes the card.
        const known = connHint?.stateGeneration;
        if (connHint && known && success.stateGeneration && BigInt(success.stateGeneration) > BigInt(known)) {
          renderConnState({
            ...connHint, control: success.control, latches: success.latches, stateGeneration: success.stateGeneration,
            recoveryAvailable: hasRestrictiveLatch(success.latches) && connHint.recoveryAvailable,
          });
        }
        tellLifted();
        return;
      }
      const payload: unknown = await res.json().catch(() => null);
      if (recoveryRequest !== request) return;
      // `finishRecovery` aborts the signal only after the error body was read above.
      finishRecovery(request);
      const code = payload && typeof payload === 'object' ? (payload as { code?: unknown }).code : undefined;
      if (typeof code === 'string' || res.status === 503) tell(confirming(recoveryRefusal(code)), 'error', code !== 'key-rotation-required');
      else tell(confirming('recover.unconfirmed'), 'error', 'reconnect');
    };
    await poll();
  }

  chrome.append(status, notice, latchBanner, killFacts);
  container.append(workspace);

  const stepUp = options.stepUp ?? createBrowserStepUpClient({
    schedule: options.schedule,
    window: doc.defaultView ?? undefined,
  });
  if (doc.location?.pathname === '/enrolment/approve') {
    pulse.hidden = true;
    const ref = new URLSearchParams(doc.location.search).get('ceremonyRef') ?? '';
    enrollment = enrollmentPage(workspace, ref, fetchFn);
  } else remote = mountRemote(workspace, {
    connectionBadge: pulse, connect: options.connect, terminal: options.terminal, stopIfIncarnation: options.stopIfIncarnation,
    fetchImpl: fetchFn, stepUp, autoReconnect: true, schedule: options.schedule,
    onRecoverChallenge,
    onRecoverRefused,
    onUnlinked() {
      const read = ++siteRead;
      // Only the last read counts: an older answer never replaces it.
      const current = () => !disposed && !signedOut && read === siteRead;
      void fetchFn('/api/v1/enrollment/site-connection', { credentials: 'same-origin' }).then(async (res) => {
        const body: unknown = res.ok ? await res.json().catch(() => null) : null;
        if (!current()) return;
        if (!body || typeof body !== 'object') { remote?.setSiteConnectionFailed(); return; }
        const record = body as Record<string, unknown>;
        const pick = (key: string) => {
          const value = record[key];
          return typeof value === 'string' ? value : undefined;
        };
        remote?.setSiteConnection({
          endpoint: pick('endpoint'), meshId: pick('meshId'),
          tenantId: pick('tenantId'), enrolmentRef: pick('enrolmentRef'),
        });
      }, () => { if (current()) remote?.setSiteConnectionFailed(); });
    },
    onRestrictiveTransition() {
      // A restrictive transition clears any pending recovery on this connection, unless it is
      // its own success: the answer follows, and says that another lock remains.
      if (recoveryLift) return;
      const pending = recoveryRequest !== undefined;
      cancelRecovery();
      if (noticeKey !== 'recover.connection-lost') tell(pending ? confirming('stepUp.restricted') : 'stepUp.restricted');
    },
    onConnectionState(next, detail) {
      updateBadge(next);
      if (detail?.connState) {
        recoveryLift = connHint !== undefined && isRecoveryLift(connHint, detail.connState);
        renderConnState(detail.connState);
      }
      if (next === 'reconnecting' || next === 'closed') dropReview();
      if (next === 'live') cancelAuthReprobe();
      live = next === 'live';
      holdStops(stopping);
      // The challenge belongs to the connection that asked for it: it died with it.
      if (next !== 'live' && recoveryRequest) {
        cancelRecovery();
        tell(confirming('recover.connection-lost'), 'error', true);
      }
      if (next === 'reconnecting' || detail?.authClose) {
        cancelAuthReprobe();
        reprobeSession(Boolean(detail?.authClose), 0);
      }
    },
  });
  return {
    dispose() {
      disposed = true;
      compact?.removeEventListener('change', placeActions);
      cancelAuthReprobe();
      closeReviews();
      cancelRecovery();
      enrollment?.dispose();
      remote?.dispose();
      remote = undefined;
      container.remove();
    },
  };
}


if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('remote-root');
  if (mountPoint) {
    document.documentElement.lang = preferredLocale(window);
    void bootstrapRemoteShell(mountPoint);
  }
}
