import { enrollmentPage } from './enrollment.ts';
import { mountRemote } from '../catalogue/index.ts';
import type { ConnectionState, ConnState } from '../catalogue/index.ts';
import type { ConnectBrowser } from '../catalogue/transport.ts';
import {
  hasRestrictiveLatch,
  latchBannerCopy,
  readRecoverySuccessBody,
  recoveryButtonLabels,
  recoveryDialogCopy,
  recoveryExecutePath,
} from '../catalogue/conn-state.ts';
import type { RecoveryOp } from '../catalogue/conn-state.ts';
import { action, confirmation } from '../session-controls/view.ts';
import { KILL_PATH, killConfirmCopy, killFactCopy, killStatusCopy, killUnconfirmedCopy, readKillResult, revokeKeyLabel } from '../session-controls/kill.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { createBrowserStepUpClient } from '../step-up/client.ts';
import type { RecoveryChallenge, StepUpCeremony, StepUpClientPort, StepUpFlowOutcome } from '../step-up/port.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { messages } from '../i18n/messages.ts';
import { localizeTexts, setText } from '../i18n/text.ts';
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

const stateLabels = {
  en: { connecting: 'Connecting…', live: '● live', reconnecting: 'Reconnecting…', closed: 'Disconnected', stopped: 'Stopped' },
  fr: { connecting: 'Connexion…', live: '● en ligne', reconnecting: 'Reconnexion…', closed: 'Déconnecté', stopped: 'Arrêté' },
};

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

export const sessionUnavailableCopy = {
  fr: { message: 'Impossible de vérifier ta session pour le moment. Réessaie dans un instant.', retry: 'Réessayer' },
  en: { message: 'Your session cannot be verified right now. Try again in a moment.', retry: 'Try again' },
} as const;

function sessionUnavailableLabels(doc: Document) {
  return sessionUnavailableCopy[doc.documentElement.lang === 'en' ? 'en' : 'fr'];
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
    const labels = sessionUnavailableLabels(doc);
    const container = Object.assign(doc.createElement('main'), { className: 'st-appShell' });
    const card = Object.assign(doc.createElement('section'), { className: 'st-empty-state' });
    const message = Object.assign(doc.createElement('p'), { textContent: labels.message });
    message.setAttribute('role', 'alert');
    card.append(message);
    const retry = action(card, labels.retry, () => {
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
  language.value = doc.documentElement.lang === 'fr' ? 'fr' : 'en';
  const actions = Object.assign(doc.createElement('div'), { id: 'account-actions' });
  const account = Object.assign(doc.createElement('span'), { className: 'st-identityMenu__meta' });
  account.append(
    Object.assign(doc.createElement('strong'), { className: 'st-identityMenu__name', textContent: session.email }),
    Object.assign(doc.createElement('span'), { className: 'st-identityMenu__email', textContent: session.tenantId }),
  );
  account.title = session.email;
  const pulse = Object.assign(doc.createElement('span'), { className: 'st-badge st-badge--neutral', textContent: stateLabels.en.connecting });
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
  function tell(key: MessageKey, tone: 'info' | 'success' | 'error' = 'info', restart = false) {
    noticeKey = key;
    notice.className = 'st-alert st-alert--' + tone;
    notice.hidden = false;
    if (noticeText.textContent !== messages[key][doc.documentElement.lang === 'fr' ? 'fr' : 'en']) setText(noticeText, key);
    recoveryRestart.hidden = !restart;
  }
  const workspace = doc.createElement('div');
  const utility = Object.assign(doc.createElement('div'), { className: 'st-appHeader__burger' });
  utility.append(tools);
  bar.append(identity, utility);
  header.append(bar);
  chrome.append(header);
  tools.append(language);
  const menu = action(tools, '☰', () => setDrawer(actions.hidden));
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
  let killInFlight = false;
  let killed = false;
  let probeSeq = 0;
  let authReprobeCancel: (() => void) | undefined;
  let enrollment: ReturnType<typeof enrollmentPage> | undefined;
  let remote: ReturnType<typeof mountRemote> | undefined;
  let connHint: ConnState | undefined;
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
        status.textContent = sessionUnavailableLabels(doc).message;
        if (authClose && seq === probeSeq && attempt < AUTH_REPROBE_DELAYS_MS.length) {
          authReprobeCancel = schedule(AUTH_REPROBE_DELAYS_MS[attempt], () => {
            authReprobeCancel = undefined;
            reprobeSession(true, attempt + 1);
          });
        }
        return;
      }
      if (authClose && seq === probeSeq) {
        if (status.textContent === sessionUnavailableLabels(doc).message) status.textContent = '';
        remote?.resumeReconnect();
      }
    });
  }

  function endSession() {
    if (disposed || signedOut) return;
    signedOut = true;
    compact?.removeEventListener('change', placeActions);
    cancelAuthReprobe();
    killConfirm.hide();
    cancelRecovery();
    enrollment?.dispose();
    remote?.dispose();
    remote = undefined;
    redirectToLogin(root);
  }
  const stopAll = action(actions, 'Stop all remote control', () => {
    if (compact?.matches) setDrawer(false);
    killConfirm.show(killConfirmCopy);
  }, 'danger');
  const signOut = action(actions, 'Sign out', () => {
    signOut.disabled = true;
    status.textContent = '';
    void fetchFn('/auth/logout', { method: 'POST', credentials: 'same-origin' }).then((res) => {
      if (disposed || signedOut) return;
      if (!res.ok) {
        signOut.disabled = false;
        status.textContent = 'Échec de la déconnexion. Réessaie.';
        return;
      }
      endSession();
    }, () => {
      if (disposed || signedOut) return;
      signOut.disabled = false;
      status.textContent = 'Échec de la déconnexion. Réessaie.';
    });
  });
  let connectionState: ConnectionState | 'stopped' = 'connecting';
  function updateBadge(next: typeof connectionState) {
    connectionState = next;
    pulse.textContent = stateLabels[language.value === 'fr' ? 'fr' : 'en'][next];
    pulse.className = 'st-badge st-badge--' + (next === 'live' ? 'success' : 'neutral');
  }
  function localizeShell() {
    const fr = language.value === 'fr';
    doc.documentElement.lang = language.value;
    language.setAttribute('aria-label', fr ? 'Langue' : 'Language');
    menu.setAttribute('aria-label', fr ? 'Compte et commandes' : 'Account and controls');
    stopAll.textContent = fr ? 'Arrêter tout contrôle à distance' : 'Stop all remote control';
    signOut.textContent = fr ? 'Se déconnecter' : 'Sign out';
    updateBadge(connectionState);
    enrollment?.localize();
    remote?.localize();
    localizeTexts(container);
  }
  language.addEventListener('change', localizeShell);
  localizeShell();
  const killConfirm = confirmation(chrome, 'Confirm stop all', 'Cancel', () => {
    const revokeKey = killConfirm.dangerChecked();
    killInFlight = true;
    stopAll.disabled = true;
    void fetchFn(KILL_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revokeKey }),
    }).then(async (res) => {
      killInFlight = false;
      if (disposed || signedOut) return;
      if (!res.ok) { stopAll.disabled = false; status.textContent = 'Stop all request failed'; return; }
      // fenced / persisted / workstationAcked are three distinct facts: render them separately.
      const result = readKillResult(await res.json().catch(() => null));
      if (!result) {
        // An unparseable 200 body is a failed, unconfirmed stop: the one control that
        // can retry it stays usable, exactly like the `!res.ok` path.
        stopAll.disabled = false;
        status.textContent = killUnconfirmedCopy;
        return;
      }
      killed = true;
      renderKillFacts(result, revokeKey);
      updateBadge('stopped');
      // r4 three stop facts: the status line is derived from the facts only.
      status.textContent = killStatusCopy(result);
    }, () => {
      killInFlight = false;
      if (!disposed && !signedOut) { stopAll.disabled = false; status.textContent = 'Stop all request failed'; }
    });
  }, undefined, { dangerLabel: revokeKeyLabel });

  function renderKillFacts(result: ReturnType<typeof readKillResult>, revokeKey: boolean) {
    killFacts.replaceChildren();
    if (!result) { killFacts.hidden = true; return; }
    const lines: string[] = [
      killFactCopy.fenced,
      result.persisted ? killFactCopy.persistedYes : killFactCopy.persistedNo,
      result.workstationAcked ? killFactCopy.ackedYes : killFactCopy.ackedNo,
    ];
    if (revokeKey) lines.push('Clé du poste révoquée.');
    if (result.stateGeneration !== null) {
      // Decimal string rendered as-is: never converted to a JS number.
      lines.push(`Génération d'état : ${result.stateGeneration}`);
    }
    for (const line of lines) {
      const p = doc.createElement('p');
      p.textContent = line;
      killFacts.append(p);
    }
    if (!result.persisted) {
      const danger = doc.createElement('p');
      danger.className = 'st-field__error';
      danger.textContent = latchBannerCopy.persistedPending;
      killFacts.append(danger);
    }
    killFacts.hidden = false;
  }

  // The success text follows the locks on screen, never the answer alone.
  function tellLifted() {
    tell(connHint && hasRestrictiveLatch(connHint.latches) ? 'recover.doneOne' : 'recover.done', 'success');
  }

  // Renders the latch set of `conn.state` (display hint only, zero trust). r4: every effective
  // latch is listed separately, and the predecessor-barrier hint gets its own distinct state.
  function renderConnState(hint: ConnState) {
    connHint = hint;
    if (!notice.hidden && (noticeKey === 'recover.done' || noticeKey === 'recover.doneOne')) tellLifted();
    latchBanner.replaceChildren();
    const latches = hint.latches;
    const anyLatch = hasRestrictiveLatch(latches);
    if (!anyLatch && hint.persisted && !hint.brokerFencePending) {
      latchBanner.hidden = true;
      if (!recoveryRequest && !notice.classList.contains('st-alert--success')) notice.hidden = true;
      return;
    }
    latchBanner.hidden = false;
    if (latches.killed) latchBanner.append(latchLine(latchBannerCopy.killed), recoveryButton('reactivate'));
    if (latches.quarantined) latchBanner.append(latchLine(latchBannerCopy.quarantined), recoveryButton('unquarantine'));
    if (latches.recoveryRequired) {
      latchBanner.append(latchLine(latchBannerCopy.recoveryRequired));
      latchBanner.append(recoveryButton('resume-after-unclean'));
      latchBanner.append(action(latchBanner, recoveryDialogCopy.keepStopped, () => { void postKill(false); }));
      latchBanner.append(action(latchBanner, recoveryDialogCopy.revokeKey, () => { void postKill(true); }));
    }
    // r4 §4.3.9: distinct « waiting for the previous broker authority to expire » state while the
    // predecessor-fencing barrier has not completed. Display hint, not client-side authorization.
    if (hint.brokerFencePending) {
      latchBanner.append(latchLine(latchBannerCopy.brokerFencePending));
      if (!hint.recoveryAvailable) latchBanner.append(latchLine(latchBannerCopy.recoveryUnavailable));
    }
    if (!hint.persisted) {
      const danger = doc.createElement('p');
      danger.className = 'st-field__error';
      danger.textContent = latchBannerCopy.persistedPending;
      latchBanner.append(danger);
    }
    if (hint.mode === 'restricted') latchBanner.append(latchLine(latchBannerCopy.restrictedMode));
    if (hint.stateGeneration !== undefined) {
      // Decimal string, displayed verbatim — never a JS number.
      latchBanner.append(latchLine(`Génération d'état : ${hint.stateGeneration}`));
    }
  }

  function latchLine(copy: string): HTMLElement {
    const p = doc.createElement('p');
    p.textContent = copy;
    return p;
  }

  function recoveryButton(op: RecoveryOp): HTMLButtonElement {
    const buttonEl = action(latchBanner, recoveryButtonLabels[op], () => { startRecovery(op); });
    // r4: recovery controls stay disabled while recoveryAvailable is false (e.g. during the
    // predecessor barrier). The hint never authorizes anything; the server re-checks anyway.
    buttonEl.disabled = !(connHint?.recoveryAvailable ?? true);
    return buttonEl;
  }

  function postKill(revokeKey: boolean): Promise<void> {
    return fetchFn(KILL_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revokeKey }),
    }).then(async (res) => {
      if (disposed || signedOut) return;
      if (!res.ok) { status.textContent = 'Stop all request failed'; return; }
      const result = readKillResult(await res.json().catch(() => null));
      if (!result) {
        // Same fail-closed rule as the banner path: an unparseable 200 never latches
        // `killed`, so a reconnect still re-enables the stop control for a retry.
        status.textContent = killUnconfirmedCopy;
        return;
      }
      killed = true;
      renderKillFacts(result, revokeKey);
      updateBadge('stopped');
      status.textContent = killStatusCopy(result);
    }, () => {
      if (!disposed && !signedOut) status.textContent = 'Stop all request failed';
    });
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
    if (disposed || signedOut || (recoveryRequest && !recoveryDetached)) return;
    // r4 display hint: while recoveryAvailable is false (predecessor barrier pending) no
    // recovery ceremony starts. The server independently refuses with recovery-unavailable.
    if (connHint && !connHint.recoveryAvailable) {
      tell('recover.barrier', 'error');
      return;
    }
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
    tell('stepUp.inProgress');
    // The blank popup opens synchronously inside this click, before any await and before
    // ctl.recover leaves the tab. The wake-up is an execution accelerator: an immediate
    // execution POST once the challenge is held. The 2 s acquire tick never drives
    // recovery, so the endpoint's `retryAfterMs` paces the poll (R2-MINOR-1).
    recoveryCeremony = openRecoveryCeremony(request);
    const ceremony = recoveryCeremony;
    void ceremony.done().then((outcome) => onRecoveryCeremonyDone(request, ceremony, op, outcome));
    if (recoveryCeremony.popup === null) {
      tell('stepUp.popupBlocked', 'error');
      offerRecoveryFallback(op);
    }
    if (!remote?.requestRecovery(op)) {
      cancelRecovery();
      tell('recover.connection-lost', 'error', true);
    }
  }

  // The `conn.state` of our own success, published before the answer: the lock this recovery
  // lifts is gone and no other one was set.
  function isRecoveryLift({ latches: before }: ConnState, { latches: after }: ConnState): boolean {
    const target = currentRecoveryOp === 'unquarantine' ? 'quarantined'
      : currentRecoveryOp === 'reactivate' ? 'killed' : 'recoveryRequired';
    return recoveryRequest !== undefined && before[target] && !after[target] &&
      (['killed', 'quarantined', 'recoveryRequired'] as const).every((latch) => before[latch] || !after[latch]);
  }

  function openRecoveryCeremony(request: AbortController): StepUpCeremony {
    return stepUp.openCeremony(request.signal, {
      onWake: () => accelerateRecoveryPoll(request),
      onDetached() {
        if (recoveryRequest !== request) return;
        recoveryDetached = true;
        tell('stepUp.detached', 'info', true);
      },
    });
  }

  // One persistent second-gesture button, rendered outside the replaced banner children so a
  // conn.state re-render never wipes it. The gesture reopens a fresh popup with the held
  // ticket — it never mints a second challenge.
  const recoveryFallback = action(noticeActions, '', () => { reopenRecovery(); }, 'primary');
  setText(recoveryFallback, 'stepUp.continue');
  const recoveryRestart = action(noticeActions, '', () => { if (currentRecoveryOp) startRecovery(currentRecoveryOp); }, 'primary');
  setText(recoveryRestart, 'recover.restart');
  recoveryRestart.hidden = true;
  recoveryFallback.hidden = true;

  function offerRecoveryFallback(_op: RecoveryOp) {
    if (disposed || signedOut) return;
    recoveryFallback.hidden = false;
  }

  function reopenRecovery() {
    const request = recoveryRequest;
    const challenge = recoveryChallenge;
    if (disposed || signedOut || !request || !challenge || request.signal.aborted) return;
    recoveryFallback.hidden = true;
    tell('stepUp.inProgress');
    // A fresh blank popup, opened synchronously inside this second click gesture.
    const ceremony = openRecoveryCeremony(request);
    recoveryCeremony = ceremony;
    void ceremony.done().then((outcome) => onRecoveryCeremonyDone(request, ceremony, currentRecoveryOp ?? 'reactivate', outcome));
    if (ceremony.popup === null) {
      tell('stepUp.popupBlocked', 'error');
      offerRecoveryFallback(currentRecoveryOp ?? 'reactivate');
      return;
    }
    if (!ceremony.started) ceremony.start(challenge.startTicket, challenge.ticketExpiresAtMs, challenge.expiresAtMs);
  }

  function onRecoverChallenge(challenge: RecoveryChallenge) {
    if (disposed || signedOut || !recoveryRequest) return;
    recoveryChallenge = challenge;
    if (recoveryCeremony && recoveryCeremony.popup && !recoveryCeremony.started) {
      recoveryCeremony.start(challenge.startTicket, challenge.ticketExpiresAtMs, challenge.expiresAtMs);
      tell('stepUp.inProgress');
    } else if (recoveryCeremony && recoveryCeremony.popup === null) {
      offerRecoveryFallback(currentRecoveryOp ?? 'reactivate');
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
      tell('stepUp.popupBlocked', 'error');
      offerRecoveryFallback(op);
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
    const message: MessageKey = outcome.status === 'failed'
      ? (outcome.reason === 'ticket-expired' ? 'stepUp.ticketExpired'
        : outcome.reason === 'unavailable' ? 'stepUp.unavailable'
        : 'stepUp.channelError')
      : outcome.status === 'timeout' ? 'stepUp.timeout'
      : 'stepUp.popupClosed';
    tell(message, 'error', true);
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
        tell('recover.generic', 'error', true);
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
          tell('recover.generic', 'error', true);
          finishRecovery(request);
          return;
        }
        if (challenge.expiresAtMs !== undefined && Date.now() >= challenge.expiresAtMs) {
          tell('stepUp.acquire-challenge-expired', 'error', true);
          finishRecovery(request);
          return;
        }
        const retryAfterMs = payload && typeof payload === 'object' &&
          Number.isSafeInteger((payload as { retryAfterMs?: unknown }).retryAfterMs)
          ? (payload as { retryAfterMs: number }).retryAfterMs
          : RECOVERY_RETRY_DEFAULT_MS;
        tell(recoveryDetached ? 'stepUp.detached' : 'stepUp.pending', 'info', recoveryDetached);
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
          tell('recover.generic', 'error', true);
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
      const reason = `recover.${code}`;
      tell(Object.hasOwn(messages, reason) ? reason as MessageKey : 'recover.generic', 'error', code !== 'key-rotation-required');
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
    onUnlinked() {
      void fetchFn('/api/v1/enrollment/site-connection', { credentials: 'same-origin' }).then(async (res) => {
        if (disposed || signedOut) return;
        if (!res.ok) { remote?.setSiteConnectionFailed(); return; }
        const body: unknown = await res.json().catch(() => null);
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
      }, () => { if (!disposed && !signedOut) remote?.setSiteConnectionFailed(); });
    },
    onRestrictiveTransition() {
      // A restrictive transition clears any pending recovery on this connection, unless it is
      // its own success: the answer follows, and says that another lock remains.
      if (recoveryLift) return;
      cancelRecovery();
      if (noticeKey !== 'recover.connection-lost') tell('stepUp.restricted');
    },
    onConnectionState(next, detail) {
      updateBadge(next);
      if (detail?.connState) {
        recoveryLift = connHint !== undefined && isRecoveryLift(connHint, detail.connState);
        renderConnState(detail.connState);
      }
      if (next === 'reconnecting' || next === 'closed') {
        killConfirm.hide();
        if (!killInFlight && !killed) stopAll.disabled = false;
      }
      if (next === 'live') cancelAuthReprobe();
      recoveryRestart.disabled = next !== 'live';
      // The challenge belongs to the connection that asked for it: it died with it.
      if (next !== 'live' && recoveryRequest) {
        cancelRecovery();
        tell('recover.connection-lost', 'error', true);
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
      killConfirm.hide();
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
    const wanted = navigator.languages.map((tag) => tag.slice(0, 2).toLowerCase());
    document.documentElement.lang = wanted.find((tag) => tag === 'fr' || tag === 'en') ?? 'en';
    void bootstrapRemoteShell(mountPoint);
  }
}
