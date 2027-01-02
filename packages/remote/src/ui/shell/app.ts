import {
  clearPendingSignOut, isStandaloneApp, openKeptStore, readPendingSignOut,
  recordPendingSignOut, shouldFinishSignOut, type KeptStore,
} from '../../../../site-header/src/kept.ts';
import { createKeptDrafts, REMOTE_PENDING_SIGNOUT_KEY, remotePersonMark, withinKeptTime, type KeptDrafts } from '../chat/drafts.ts';
import { REQUEST_LIMIT_MS } from '../chat/reader.ts';
import { enrollmentPage } from './enrollment.ts';
import { mountRemote, type RemoteOptions } from '../catalogue/index.ts';
import type { ConnState } from '../catalogue/index.ts';
import { readable } from '../catalogue/naming.ts';
import type { ConnectBrowser } from '../catalogue/transport.ts';
import {
  hasRestrictiveLatch,
  readRecoverySuccessBody,
  recoveryExecutePath,
  serves,
} from '../catalogue/conn-state.ts';
import type { RecoveryOp } from '../catalogue/conn-state.ts';
import { action, confirmation } from '../session-controls/view.ts';
import { stoppedAt } from '../session-controls/kill.ts';
import { stopOrders } from '../session-controls/stop-order.ts';
import type { StopNews } from '../session-controls/stop-order.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { createBrowserStepUpClient } from '../step-up/client.ts';
import type { RecoveryChallenge, StepUpCeremony, StepUpClientPort, StepUpFlowOutcome } from '../step-up/port.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { messages } from '../i18n/messages.ts';
import { localizeTexts, preferredLocale, setActionText, setLabel, setText, shows, t } from '../i18n/text.ts';
import type { Values } from '../i18n/text.ts';
import type { MountTerminal } from '../terminal/xterm.ts';
import { siteHeader } from './header.ts';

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
  readonly modelSettings?: RemoteOptions['modelSettings'];
  readonly terminal?: MountTerminal;
  readonly stopIfIncarnation?: StopIfIncarnation;
  readonly stepUp?: StepUpClientPort;
  readonly schedule?: (delayMs: number, callback: () => void) => () => void;
  readonly kept?: KeptStore;
  readonly storage?: Storage | null;
  readonly now?: () => number;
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
// After a server auth close the catalogue waits for `resumeReconnect()`. A site whose database is silent
// closes its pages this way too: the page asks again after each of these waits, then after the last one
// again, as long as it takes. Reconnect asks at once.
export const AUTH_REPROBE_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000];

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
  const probe = await withinKeptTime(async (signal): Promise<SessionProbe> => {
    const response = await fetchFn('/auth/session', { credentials: 'same-origin', signal });
    if (response.status === 401) return { kind: 'unauthenticated' };
    if (response.status === 200) {
      const payload: unknown = await response.json();
      if (isSessionInfo(payload)) return { kind: 'ok', session: payload };
    }
    return { kind: 'unavailable' };
  }, REQUEST_LIMIT_MS);
  return probe ?? { kind: 'unavailable' };
}

const LATCHES = ['killed', 'quarantined'] as const;

// A confirmation that did not go through: an installed page may never open its window, so it says where to go instead.
const useBrowserKeys: readonly MessageKey[] = ['stepUp.popupBlocked', 'stepUp.detached', 'recover.noAnswer', 'stepUp.timeout', 'stepUp.popupClosed', 'stepUp.channelError'];

const isTicketExpired = ({ ticketExpiresAtMs }: RecoveryChallenge) => ticketExpiresAtMs !== undefined && Date.now() >= ticketExpiresAtMs;

/** Why the site refused to lift a lock. */
function recoveryRefusal(code: unknown): MessageKey {
  if (code === undefined || code === 'audit-unavailable' || code === 'broker-generation-unconfirmed') return 'recover.recovery-unavailable';
  const key = `recover.${code}`;
  return Object.hasOwn(messages, key) ? key as MessageKey : 'recover.generic';
}

function safeStorage(win: Window | null): Storage | null { try { return win?.localStorage ?? null; } catch { return null; } }
async function postLogout(fetchFn: typeof fetch): Promise<{ readonly ok: boolean; readonly status?: number }> {
  const reply = await withinKeptTime(async (signal) => {
    const res = await fetchFn('/auth/logout', { method: 'POST', credentials: 'same-origin', redirect: 'manual', signal });
    return { ok: res.ok || res.type === 'opaqueredirect' || res.status === 401, status: res.status };
  }, REQUEST_LIMIT_MS);
  return reply ?? { ok: false };
}

function pendingSignOutStop(parent: HTMLElement, session: RemoteShellSessionInfo, fetcher: typeof fetch, schedule: typeof defaultSchedule) {
  const doc = parent.ownerDocument;
  const area = Object.assign(doc.createElement('section'), { className: 'st-empty-state remote-stop' });
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const texts: Record<StopNews, MessageKey> = {
    placed: 'stop.writing', writing: 'stop.writing', silent: 'stop.noAnswer',
    confirmed: 'stop.done', lifted: 'stop.lifted', conflict: 'stop.refused',
  };
  const stops = stopOrders({
    owner: [session.tenantId, session.userId], win: doc.defaultView, fetcher, schedule,
    leaves() {}, signIn() {},
    changed(news) { setText(status, texts[news]); },
  });
  const explanation = doc.createElement('p');
  setText(explanation, 'stop.explain');
  area.append(explanation);
  const stop = setActionText(action(area, null, () => {
    if (stops.pending) stops.go(true); else confirm.show('stop.explain');
  }, 'danger'), 'stop.remote');
  const confirm = confirmation(area, 'stop.remote', () => { stops.place(); stop.focus(); }, () => stop.focus(), { danger: true });
  area.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.target === stop) return;
    event.preventDefault();
    confirm.hide();
    stop.focus();
  });
  area.append(status);
  parent.append(area);
  if (stops.pending) setText(status, 'stop.writing');
  stops.go();
  return () => stops.dispose();
}

export async function bootstrapRemoteShell(root: HTMLElement, options: BootstrapRemoteShellOptions = {}): Promise<{ dispose(): void }> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const doc = root.ownerDocument, win = doc.defaultView;
  const storage = options.storage === undefined ? safeStorage(win) : options.storage;
  const ownedKept = !options.kept;
  const kept = options.kept ?? openKeptStore({ installed: () => isStandaloneApp(win), storage, now: options.now });
  let disposed = false, mounted: { dispose(): void } | undefined, offlineListener: (() => void) | undefined;
  let disposeCardStop: (() => void) | undefined;
  const clearCardStop = () => { disposeCardStop?.(); disposeCardStop = undefined; };
  const eraseNotice = Object.assign(doc.createElement('section'), { className: 'st-alert st-alert--error' });
  let eraseFailed = false;
  let eraseHost: HTMLElement | undefined;
  let offlineCard: HTMLElement | undefined;
  const showEraseFailure = (failed: boolean) => {
    eraseFailed = failed;
    if (failed) eraseHost?.prepend(eraseNotice); else eraseNotice.remove();
    if (offlineCard) offlineCard.hidden = failed;
  };
  const eraseMessage = doc.createElement('p');
  eraseMessage.setAttribute('role', 'alert');
  setText(eraseMessage, 'account.eraseFailed');
  eraseNotice.append(eraseMessage);
  const erase = async (signal?: AbortSignal) => {
    const erased = await kept.erase(signal) || (!signal?.aborted && await kept.erase(signal));
    if (!signal?.aborted) showEraseFailure(!erased);
    return erased;
  };
  const tryErase = async () => {
    const erased = await withinKeptTime(erase, 1_000, options.schedule);
    showEraseFailure(erased !== true);
    return erased === true;
  };
  let settling = false;
  let retryButton: HTMLButtonElement | undefined;
  const eraseRetry = action(eraseNotice, 'session.retry', () => {
    void runSettlement(async () => {
      const erased = await tryErase();
      const pending = readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY);
      if (!disposed && pending && (!mounted || erased)) await settle(await probeSession(fetchFn), true);
    });
  });
  function updateRetryButtons() {
    // Keep the new card's retry in the focus order while a request is pending.
    eraseRetry.setAttribute('aria-disabled', String(settling));
    retryButton?.setAttribute('aria-disabled', String(settling));
  }
  async function runSettlement(run: () => Promise<void>) {
    if (disposed || settling) return;
    settling = true;
    updateRetryButtons();
    try { await run(); } finally { settling = false; updateRetryButtons(); }
  }
  const retrySettlement = (focus: boolean) => runSettlement(async () => settle(await probeSession(fetchFn), focus));
  const clearOffline = () => { if (offlineListener) { win?.removeEventListener('online', offlineListener); offlineListener = undefined; } };
  const renderCard = (key: MessageKey, focusRetry = false, watchOnline = false, session?: RemoteShellSessionInfo) => {
    clearOffline();
    clearCardStop();
    const container = Object.assign(doc.createElement('main'), { className: 'st-appShell' });
    const card = Object.assign(doc.createElement('section'), { className: 'st-empty-state' });
    const message = doc.createElement('p');
    setText(message, key);
    message.setAttribute('role', 'alert');
    card.append(message);
    const retry = retryButton = action(card, 'session.retry', () => { void retrySettlement(true); });
    updateRetryButtons();
    container.append(card);
    eraseHost = container;
    offlineCard = key === 'session.unavailable' ? undefined : card;
    showEraseFailure(eraseFailed);
    root.replaceChildren(container);
    if (session) disposeCardStop = pendingSignOutStop(container, session, fetchFn, options.schedule ?? defaultSchedule);
    if (focusRetry) (eraseFailed ? eraseRetry : retry).focus();
    if (watchOnline && win) {
      offlineListener = () => { void retrySettlement(false); };
      win.addEventListener('online', offlineListener);
    }
  };
  const renderPending = (focusRetry: boolean, status?: number, session?: RemoteShellSessionInfo) => {
    if (status === undefined) renderCard('account.signOutOffline', focusRetry, true);
    else renderCard('account.signOutUnfinished', focusRetry, false, session);
  };
  const showPendingSignOut = (status?: number, session?: RemoteShellSessionInfo) => {
    mounted = undefined;
    renderPending(true, status, session);
  };
  // The site refuses an open page that still has a sign-out to finish: the same path as at the start, under the same card.
  const finishRefused = () => {
    showPendingSignOut();
    void runSettlement(() => settle({ kind: 'unauthenticated' }, true));
  };
  const mount = (session: RemoteShellSessionInfo, person?: string, keptDrafts?: KeptDrafts) => {
    clearCardStop();
    offlineCard = undefined;
    retryButton = undefined;
    mounted = mountRemoteShell(root, session, fetchFn, options, kept, storage, person, keptDrafts, showPendingSignOut, finishRefused, tryErase, (chrome) => {
      eraseHost = chrome;
      showEraseFailure(eraseFailed);
    });
  };
  const unmount = () => { mounted?.dispose(); mounted = undefined; };
  const settle = async (probe: SessionProbe, focusRetry = false): Promise<void> => {
    if (disposed) return;
    clearOffline();
    const pending = readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY);
    if (probe.kind === 'unauthenticated') {
      if (kept.needsErase()) await tryErase();
      await kept.clearCopies();
      if (disposed) return;
      // A refused session can still wait for the record of its end: the sign-out leaves once more, and its answer settles the mark.
      const reply = pending && await postLogout(fetchFn);
      if (disposed) return;
      unmount();
      // Once the site has answered, only the button asks again. Without an answer, the return of the network does too.
      if (reply && !reply.ok) return renderPending(focusRetry, reply.status);
      clearCardStop();
      if (reply) clearPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY);
      return redirectToLogin(root);
    }
    if (probe.kind === 'unavailable') {
      if (kept.needsErase()) await tryErase();
      if (!disposed && !mounted) renderCard(pending ? 'account.signOutOffline' : 'session.unavailable', focusRetry, Boolean(pending));
      return;
    }
    const installed = kept.isInstalled();
    const person = (pending || installed) && globalThis.crypto?.subtle
      ? await remotePersonMark(probe.session.tenantId, probe.session.userId)
      : undefined;
    if (disposed) return;
    if (pending) {
      if (shouldFinishSignOut(pending, { person, sessionEndsAt: probe.session.expiresAt })) {
        if (kept.needsErase()) await tryErase();
        if (disposed) return;
        const reply = await postLogout(fetchFn);
        if (disposed) return;
        unmount();
        if (reply.ok) { clearCardStop(); clearPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY); redirectToLogin(root); }
        else renderPending(focusRetry, reply.status, probe.session);
        return;
      }
      if (person) clearPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY);
    }
    if (mounted) return;
    const keptDrafts = installed && person ? createKeptDrafts({ kept, now: options.now, schedule: options.schedule }) : undefined;
    const needsErase = kept.needsErase();
    if (!needsErase && !keptDrafts) return mount(probe.session, person);
    const synced = await withinKeptTime(async (signal) => {
      if (needsErase && !await erase(signal)) return null;
      if (signal.aborted || !person) return null;
      return keptDrafts?.sync(person, probe.session.expiresAt, signal);
    }, 1_000, options.schedule);
    if (needsErase && kept.needsErase()) showEraseFailure(true);
    if (!synced || disposed) keptDrafts?.dispose();
    if (!disposed) mount(probe.session, person, synced ? keptDrafts : undefined);
  };
  await retrySettlement(false);
  return {
    dispose() {
      disposed = true;
      clearOffline();
      clearCardStop();
      if (mounted) mounted.dispose(); else root.replaceChildren();
      if (ownedKept) kept.close();
    },
  };
}

function mountRemoteShell(
  root: HTMLElement,
  session: RemoteShellSessionInfo,
  fetchFn: typeof fetch,
  options: BootstrapRemoteShellOptions,
  kept: KeptStore,
  storage: Storage | null,
  person: string | undefined,
  keptDrafts: KeptDrafts | undefined,
  onPendingSignOut: (status?: number, session?: RemoteShellSessionInfo) => void,
  onRefusedSignOut: () => void,
  tryErase: () => Promise<boolean>,
  putEraseNotice: (chrome: HTMLElement) => void,
): { dispose(): void } {
  const doc = root.ownerDocument;
  const header = siteHeader(root, {
    email: session.email, organisation: readable(session.tenantId, session.userId),
    stop(restoreFocus) {
      // Pressed again while a stop is on its way: the same one leaves at once, and the card says where it is.
      if (stops.pending) { stops.go(true); return; }
      signOutConfirm.hide();
      killConfirm.hide();
      returnToAccount = () => restoreFocus(false);
      killConfirm.show('stop.explain');
    },
    localize() {
      enrollment?.localize();
      remote?.localize();
      localizeTexts(container);
      drawCard();
    },
    signOut,
  });
  const { shell } = header;
  const { container, chrome, workspace } = shell;
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  // What a person closed, or has to look at, with the passkey that opens it again: a stop, a quarantine.
  const latchBanner = Object.assign(doc.createElement('section'), { className: 'st-card remote-latch-banner', hidden: true });
  latchBanner.setAttribute('aria-live', 'polite');
  // Every step of a recovery, next to the lock it lifts: in progress, lifted, or why not.
  const notice = Object.assign(doc.createElement('section'), { className: 'st-alert', hidden: true });
  const noticeText = Object.assign(doc.createElement('p'), { className: 'st-alert__message' });
  noticeText.setAttribute('role', 'status');
  const noticeActions = Object.assign(doc.createElement('div'), { className: 'st-alert__actions' });
  notice.append(noticeText, noticeActions);
  let noticeLifted = false;
  function tell(keys: MessageKey | readonly MessageKey[], tone: 'info' | 'success' | 'error' = 'info', next?: boolean | 'reconnect') {
    noticeLifted = false;
    notice.className = 'st-alert st-alert--' + tone;
    notice.hidden = false;
    if (noticeText.textContent !== t(doc, keys)) setText(noticeText, keys);
    recoveryRestart.hidden = next !== true;
    recoveryReconnect.hidden = next !== 'reconnect';
  }
  const viewport = doc.defaultView?.visualViewport;
  function fitViewport() {
    // Leave the browser's pan and zoom behavior available when the user magnifies the page.
    if (viewport?.scale === 1) {
      container.style.setProperty('--remote-viewport-height', `${viewport.height}px`);
      container.style.setProperty('--remote-viewport-top', `${viewport.offsetTop}px`);
    } else {
      container.style.removeProperty('--remote-viewport-height');
      container.style.removeProperty('--remote-viewport-top');
    }
  }
  viewport?.addEventListener('resize', fitViewport);
  viewport?.addEventListener('scroll', fitViewport);
  fitViewport();
  function releaseViewport() {
    viewport?.removeEventListener('resize', fitViewport);
    viewport?.removeEventListener('scroll', fitViewport);
  }

  let disposed = false;
  let signedOut = false;
  // The connection on which a sign-out failed: a refusal there comes from that attempt, and the page stays for a retry.
  let logoutFailedOn: number | undefined;
  let probeSeq = 0;
  let probeAnswered = 0;
  let authReprobeCancel: (() => void) | undefined;
  let enrollment: ReturnType<typeof enrollmentPage> | undefined;
  let remote: ReturnType<typeof mountRemote> | undefined;
  let connHint: ConnState | undefined;
  const stopTexts = ['stop.noAnswer', 'stop.refused', 'stop.lifted', 'stop.notSent'] as const;
  // The connection on which the site confirmed a stop of this page, until its state says it.
  let confirmedOn: number | undefined;
  let links = 0;
  let drawn = '';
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
  /** The session works: whatever put it in doubt is over. */
  function sessionWorks() {
    if (shows(status, 'session.unavailable')) status.textContent = '';
  }
  function reprobeSession(authClose: boolean, attempt: number) {
    const seq = ++probeSeq;
    void probeSession(fetchFn).then(async (probe) => {
      if (disposed || signedOut) return;
      if (probe.kind === 'unauthenticated') {
        // Logout can close the socket and reject this cookie before persisting revocation: the page then stays for a retry.
        if (signOutBusy || logoutFailedOn === links) return;
        const clearing = keptDrafts ? keptDrafts.markUnauthorized() : kept.clearCopies();
        remote?.clearDrafts();
        await clearing;
        if (disposed || signedOut || signOutBusy || logoutFailedOn === links) return;
        endSession(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY) ? onRefusedSignOut : undefined);
        return;
      }
      // Two questions can cross: the answer to the older one says nothing of now.
      if (seq < probeAnswered) return;
      probeAnswered = seq;
      if (probe.kind === 'unavailable') {
        // The site has accepted this session again since the question left. After a plain cut nothing puts it in doubt:
        // the page dials again by itself, and says so.
        if (live || !authClose) return;
        // Transient: keep the session and never redirect. Nothing else reconnects.
        setText(status, 'session.unavailable');
        if (seq === probeSeq) {
          authReprobeCancel = schedule(AUTH_REPROBE_DELAYS_MS[Math.min(attempt, AUTH_REPROBE_DELAYS_MS.length - 1)], () => {
            authReprobeCancel = undefined;
            reprobeSession(true, attempt + 1);
          });
        }
        return;
      }
      sessionWorks();
      if (authClose && seq === probeSeq) remote?.resumeReconnect();
    });
  }

  const hideKeptTexts = () => { keptDrafts?.clearLocal(); remote?.clearDrafts(); };
  const onStorage = () => { if (kept.needsErase()) hideKeptTexts(); };
  const stopKeptChanges = kept.onChange((event) => {
    if (event.type === 'erased' || (event.type === 'person-changed' && event.person !== person)) hideKeptTexts();
  });
  doc.defaultView?.addEventListener('storage', onStorage);
  const onVisibility = () => { if (doc.visibilityState === 'hidden') void keptDrafts?.flushAll(); else void keptDrafts?.checkState(); };
  const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) void keptDrafts?.checkState(); };
  if (keptDrafts) { doc.addEventListener('visibilitychange', onVisibility); doc.defaultView?.addEventListener('pageshow', onPageShow); }
  function teardown(disposeShell: boolean) {
    releaseViewport();
    stopKeptChanges();
    doc.defaultView?.removeEventListener('storage', onStorage);
    if (keptDrafts) { doc.removeEventListener('visibilitychange', onVisibility); doc.defaultView?.removeEventListener('pageshow', onPageShow); keptDrafts.dispose(); }
    header.dispose(); stops.dispose(); cancelAuthReprobe();
    killConfirm.hide(); signOutConfirm.hide(); cancelRecovery();
    enrollment?.dispose(); remote?.dispose(); remote = undefined;
    if (disposeShell) shell.dispose();
  }
  function endSession(next = () => redirectToLogin(root)) { if (disposed || signedOut) return; signedOut = true; teardown(true); next(); }
  let signOutBusy = false;
  async function performSignOut(fromConfirm: boolean): Promise<boolean> {
    if (signOutBusy || disposed || signedOut) return false;
    signOutBusy = true;
    try {
      hideKeptTexts();
      await tryErase();
      // The answer leads to the sign-in: the page goes there itself, and this request does not.
      const reply = await postLogout(fetchFn);
      if (reply.ok) { clearPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY); endSession(); return false; }
      if (kept.isInstalled() && (reply.status === undefined || reply.status >= 500)) {
        if (person) recordPendingSignOut({ person, sessionEndsAt: session.expiresAt }, storage, REMOTE_PENDING_SIGNOUT_KEY);
        endSession(() => onPendingSignOut(reply.status, session));
        return false;
      }
      logoutFailedOn = links;
      if (fromConfirm) header.signOutFailed(true);
      return true;
    } finally { signOutBusy = false; }
  }
  // Whether it failed: the session then stays open, and the menu says so.
  async function signOut(): Promise<boolean> {
    if (signOutBusy) return false;
    if (remote?.hasWaitingText() || keptDrafts?.hasWaiting()) {
      killConfirm.hide(); header.closeMenus();
      returnToAccount = () => header.shell.header()?.restoreAccount(false);
      signOutConfirm.show('account.signOutPendingText');
      return false;
    }
    return performSignOut(false);
  }
  // Keep the account and recovery controls available while the workspace is inert.
  const review = Object.assign(doc.createElement('div'), { className: 'remote-stop' });
  chrome.append(review);
  let returnToAccount: (() => void) | undefined;
  let reviewing = false;
  let confirmingSignOut = false;
  const finishReview = (open: boolean) => {
    workspace.inert = open || reviewing || confirmingSignOut;
    remote?.visibilityChanged();
    if (!open && !reviewing && !confirmingSignOut) {
      if (!disposed && !signedOut && review.contains(doc.activeElement)) returnToAccount?.();
      returnToAccount = undefined;
    }
  };
  const killConfirm = confirmation(review, 'stop.remote', () => { stops.place(); }, undefined, {
    danger: true,
    onToggle(open) { reviewing = open; finishReview(open); },
  });
  const signOutConfirm = confirmation(review, 'account.signOut', () => { void performSignOut(true); }, undefined, {
    danger: true,
    onToggle(open) { confirmingSignOut = open; finishReview(open); },
  });
  review.addEventListener('keydown', event => {
    if ((!reviewing && !confirmingSignOut) || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (confirmingSignOut) signOutConfirm.hide();
    if (reviewing) killConfirm.hide();
  });
  // The person was about to stop the site, and something else closes the review.
  function dropReview() {
    if (!reviewing) return;
    killConfirm.hide();
    setText(status, 'stop.notSent');
  }
  function clearStopText() {
    if (stopTexts.some((key) => shows(status, key))) status.textContent = '';
  }

  let siteRead = 0;
  let liftedStops = 0;
  let sentAfter = 0;
  let recoveryChoices: HTMLButtonElement[] = [];
  let live = false;
  // The stop of this page. Never its keys: the site bans its own with them, and no passkey opens it again then.
  const stops = stopOrders({
    owner: [session.tenantId, session.userId], win: doc.defaultView, fetcher: fetchFn, schedule,
    leaves() { sentAfter = liftedStops; },
    changed: onStop,
    signIn() { reprobeSession(false, 0); },
  });

  function onStop(news: StopNews) {
    if (news === 'silent') setText(status, 'stop.noAnswer');
    else clearStopText();
    if (news === 'conflict') setText(status, 'stop.refused');
    if (news === 'lifted') setText(status, 'stop.lifted');
    // A lock lifted while the answer was on its way: what is on screen is newer than this answer.
    if (news === 'confirmed' && sentAfter === liftedStops) confirmedOn = links;
    remote?.stopChanged();
    drawCard();
  }

  function holdStops() {
    const held = stops.pending !== undefined;
    header.busy(held);
    // No recovery starts while a stop is on its way: their two answers would contradict each other.
    for (const choice of recoveryChoices) choice.disabled = held;
    recoveryFallback.disabled = held;
    recoveryRestart.disabled = held || !live;
  }

  // The success text follows the state on screen, never the answer alone: a site that does not serve yet is not open again.
  function tellLifted() {
    const lifted = recoveryTarget();
    const left = LATCHES.filter((latch) => latch !== lifted && connHint?.latches[latch]);
    // Name the locks: "one of two" says neither what was opened nor what is next.
    tell(connHint && serves(connHint) ? 'recover.done'
      : [`recover.cleared.${lifted}` as const, ...left.map((latch) => `recover.left.${latch}` as const)], 'success');
    noticeLifted = true;
  }

  // Reads the state of the site (display hint only, zero trust).
  function renderConnState(hint: ConnState) {
    const before = connHint?.latches;
    // A stop that was not written yet, and that another server does not know, was forgotten: nobody lifted it.
    const lifted = before && connHint!.persisted &&
      ((before.killed && !hint.latches.killed) || (hasRestrictiveLatch(before) && !hasRestrictiveLatch(hint.latches)));
    if (lifted) liftedStops += 1;
    // The site says by itself that it is stopped, or that it is not any more.
    if (lifted || (hint.latches.killed && !before?.killed)) clearStopText();
    // It says it now, or another connection knows of no stop: it was lifted meanwhile.
    if (lifted || hint.latches.killed || confirmedOn !== links) confirmedOn = undefined;
    connHint = hint;
    // The site has written it: the answer to this page ends its wait at once.
    if (written(hint)) stops.go(true);
    if (!notice.hidden && noticeLifted) {
      // Closed again since: what was opened is no longer.
      if (hint.latches[recoveryTarget()]) notice.hidden = true;
      else tellLifted();
    }
    if (!hasRestrictiveLatch(hint.latches) && !recoveryRequest && !notice.classList.contains('st-alert--success')) notice.hidden = true;
    drawCard();
  }

  /** The site says that it has written the stop: the one of this page, as long as this page waits for one. */
  function written(hint = connHint): boolean {
    const mine = stops.pending;
    return hint !== undefined && hint.latches.killed && hint.persisted && (!mine || hint.orderId === mine.orderId);
  }

  /**
   * One card for a stop and for a quarantine, each with the passkey that lifts it. A site that only holds needs nobody: it
   * has no card. The site says its state again every two seconds: the card is drawn again only when it says something else.
   */
  function drawCard() {
    const latches = connHint?.latches;
    const mine = stops.pending;
    const said: { key: MessageKey; values?: Values }[] = [];
    if (written()) said.push(stoppedAt(doc, connHint?.lastStop?.reason === 'owner-kill' ? connHint.lastStop.at : undefined));
    // Not written yet, or the site has not heard of it. It takes a passkey only once it is.
    else if (mine || latches?.killed) said.push({ key: 'stop.writing' });
    else if (confirmedOn !== undefined) said.push({ key: 'stop.done' });
    const settled = !mine && connHint?.persisted;
    const lifts: RecoveryOp[] = settled && !connHint!.brokerFencePending
      ? [...(latches?.killed ? ['reactivate'] as const : []), ...(latches?.quarantined ? ['unquarantine'] as const : [])] : [];
    const waits = settled && latches && hasRestrictiveLatch(latches) && connHint!.brokerFencePending;
    const next = JSON.stringify([said.map(({ key, values }) => t(doc, key, values)), latches?.quarantined, lifts, waits]);
    if (next === drawn) { holdStops(); return; }
    drawn = next;
    const focused = latchBanner.contains(doc.activeElement);
    recoveryChoices = [];
    latchBanner.hidden = said.length === 0 && !latches?.quarantined;
    latchBanner.replaceChildren(...said.map(({ key, values }) => line(key, values)));
    if (lifts.includes('reactivate')) recoveryButton('reactivate');
    if (latches?.quarantined) latchBanner.append(line('lock.quarantined'));
    if (lifts.includes('unquarantine')) recoveryButton('unquarantine');
    if (waits) latchBanner.append(line('terminal.resuming'));
    if (focused) recoveryChoices[0]?.focus();
    holdStops();
  }

  function line(key: MessageKey, values?: Values): HTMLElement {
    const p = doc.createElement('p');
    setText(p, key, values);
    return p;
  }

  function recoveryButton(op: RecoveryOp) {
    latchBanner.append(line(`recover.${op}.explain`));
    const buttonEl = setActionText(action(latchBanner, null, () => { startRecovery(op); }, 'primary'), `recover.${op}`);
    setLabel(buttonEl, 'recover.passkey', 'title');
    recoveryChoices.push(buttonEl);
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
    if (disposed || signedOut || stops.pending || (recoveryRequest && !recoveryDetached)) return;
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
    const base = [`recover.now.${currentRecoveryOp ?? 'reactivate'}` as const, key] as const;
    const win = doc.defaultView;
    const standalone = (win?.navigator as (Navigator & { readonly standalone?: unknown }) | undefined)?.standalone === true;
    const installed = (typeof win?.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches) || standalone;
    return installed && useBrowserKeys.includes(key) ? [...base, 'stepUp.useBrowser' as const] : base;
  }

  function recoveryTarget(): typeof LATCHES[number] {
    return currentRecoveryOp === 'unquarantine' ? 'quarantined' : 'killed';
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
        // 200 { control, latches, stateGeneration }: exactly one lock cleared; conn.state will follow.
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
        // the lift must stay. Without that proof, the next `conn.state` closes the card.
        const known = connHint?.stateGeneration;
        if (connHint && known && success.stateGeneration && BigInt(success.stateGeneration) > BigInt(known)) {
          renderConnState({ ...connHint, latches: success.latches, stateGeneration: success.stateGeneration });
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

  chrome.append(status, notice, latchBanner);
  putEraseNotice(chrome);

  const stepUp = options.stepUp ?? createBrowserStepUpClient({
    schedule: options.schedule,
    window: doc.defaultView ?? undefined,
  });
  if (doc.location?.pathname === '/enrolment/approve') {
    const ref = new URLSearchParams(doc.location.search).get('ceremonyRef') ?? '';
    shell.body.hidden = true;
    enrollment = enrollmentPage(workspace, ref, fetchFn);
  } else remote = mountRemote(workspace, {
    shell,
    connect: options.connect, terminal: options.terminal, stopIfIncarnation: options.stopIfIncarnation,
    fetchImpl: fetchFn, autoReconnect: true, schedule: options.schedule, modelSettings: options.modelSettings,
    keptDrafts,
    stopping: () => confirmedOn !== undefined || stops.pending !== undefined,
    onRecoverChallenge,
    onRecoverRefused,
    onUnlinked() {
      const read = ++siteRead;
      // Only the last read counts. Its answer takes a longer way than the list of the workstations: without one then, there is none.
      const answered = () => { if (!disposed && !signedOut && read === siteRead) remote?.siteAnswered(); };
      void fetchFn('/api/v1/enrollment/site-connection', { credentials: 'same-origin' }).then(answered, answered);
    },
    onRestrictiveTransition(hint) {
      // A new lock clears any pending recovery on this connection, unless it is its own success: the answer follows, and
      // says that another lock remains.
      if (recoveryLift || !recoveryRequest) return;
      cancelRecovery();
      tell(confirming('recover.refused-state-changed'), 'error', hint.latches[recoveryTarget()]);
    },
    onConnectionState(next, detail) {
      if (next === 'connecting') links += 1;
      if (detail?.connState) {
        recoveryLift = connHint !== undefined && isRecoveryLift(connHint, detail.connState);
        renderConnState(detail.connState);
      }
      if (next === 'reconnecting' || next === 'closed') dropReview();
      live = next === 'live';
      if (live) {
        cancelAuthReprobe();
        sessionWorks();
        // Before anything opens on a new connection, and whichever server is behind it.
        stops.go(!detail);
      }
      holdStops();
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
  // A stop that this page did not see the end of, before it was loaded again.
  drawCard();
  stops.go();
  return {
    dispose() { disposed = true; teardown(!signedOut); },
  };
}


if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('remote-root');
  if (mountPoint) {
    document.documentElement.lang = preferredLocale(window);
    void bootstrapRemoteShell(mountPoint);
  }
}
