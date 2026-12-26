import type { CatalogueRow } from '../../catalogue/read-model.ts';
import type { ConnStateHint } from './conn-state.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { iconButton } from '../ds/controls.ts';
import { defineElements } from '../ds/elements.ts';
import { sign } from '../ds/icons.ts';
import { localeOf, localizeTexts, setText, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { RecoveryChallenge } from '../step-up/port.ts';
import { readRecoveryChallenge } from '../step-up/port.ts';
import { openTerminal } from '../terminal/view.ts';
import { createXterm } from '../terminal/xterm.ts';
import type { MountTerminal } from '../terminal/xterm.ts';
import { hasRestrictiveLatch, isRecoveryOp, readConnStateHint, resumes, serves, stoppedHere } from './conn-state.ts';
import type { RecoveryOp } from './conn-state.ts';
import { AUTH_CLOSE_CODES, connectBrowser, receiveWindow } from './transport.ts';
import type { BrowserTransport, ConnectBrowser } from './transport.ts';
import { absences } from './absence.ts';
import { openable, statusLabels, statusSigns, statusTones } from './rows.ts';
import { catalogueView } from './view.ts';
import { draftBook } from '../chat/drafts.ts';
import { sessionChat } from '../chat/session.ts';
import { sessionEmptyState } from './empty.ts';
import type { SiteConnection } from './empty.ts';

export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const;
/** The longest of these waits while the person looks at the page. */
const SEEN_DELAY_MS = 4_000;
/** The site names the workstations it knows right after the connection. A silence as long means none. */
export const ANNOUNCE_MS = 1_500;
/** What the card of a request opened stays this long after the last key, and after the end of the request. */
export const BACK_MS = 1_000;
export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface ConnectionStateDetail {
  readonly closeCode?: number;
  readonly authClose?: boolean;
  /** r3 display hint (`conn.state`): tells the shell which banner to render. The server decides. */
  readonly connState?: ConnState;
}

// `conn.state` (§2.4 step 0): zero trust, used only to choose copy and whether to offer a popup.
export type ConnState = ConnStateHint;

export interface RemoteOptions {
  fetchImpl?: typeof fetch;
  connect?: ConnectBrowser;
  terminal?: MountTerminal;
  stopIfIncarnation?: StopIfIncarnation;
  autoReconnect?: boolean;
  schedule?: (delayMs: number, callback: () => void) => () => void;
  onConnectionState?: (state: ConnectionState, detail?: ConnectionStateDetail) => void;
  /** r3: a recovery challenge arrived on this connection (`ctl.recover.state`). */
  onRecoverChallenge?: (challenge: RecoveryChallenge) => void;
  /** The recovery asked for on this connection is refused: no ticket will come. */
  onRecoverRefused?: (reason?: string) => void;
  /** r3: a restrictive latch was set on this connection; pending ceremonies are cleared. */
  onRestrictiveTransition?: (hint: ConnState) => void;
  /** Called when the authenticated view opens with no connected workstation. */
  onUnlinked?: () => void;
  /** The person stopped everything, and the site does not say yet what became of it: nothing opens before. */
  stopping?: () => boolean;
}

const defaultSchedule = (delayMs: number, callback: () => void) => {
  const timer = setTimeout(callback, delayMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

export function mountRemote(root: HTMLElement, options: RemoteOptions = {}) {
  const doc = root.ownerDocument;
  defineElements(doc.defaultView!);
  const list = doc.createElement('aside');
  list.className = 'st-appShell__navigationPanel st-navShell';
  list.setAttribute('aria-labelledby', 'session-list-heading');
  const title = doc.createElement('h1');
  title.id = 'session-list-heading';
  title.className = 'st-panelSection__heading st-typography--h4';
  setText(title, 'pane.title');
  const header = Object.assign(doc.createElement('div'), { className: 'st-navShell__header' });
  // Next to the title, on its line: a name that comes or goes moves nothing.
  const station = Object.assign(doc.createElement('small'), { className: 'remote-station', dir: 'auto' });
  header.append(title, station);
  const status = Object.assign(doc.createElement('p'), { className: 'st-navShell__subtitle' });
  status.setAttribute('role', 'status');
  const mainPanel = doc.createElement('main');
  mainPanel.className = 'st-appShell__main st-navShell__body';
  mainPanel.id = 'main-panel';
  const detail = doc.createElement('div');
  detail.id = 'terminal-panel';
  detail.hidden = true;
  const renew = () => { connectSocket(true, Boolean(options.autoReconnect)); };
  const reconnect = action(list, 'link.reconnect', renew);
  reconnect.hidden = true;
  const notice = Object.assign(doc.createElement('div'), { className: 'st-filterBar' });
  notice.append(status, reconnect);
  list.append(header, notice);
  const nodes = list.appendChild(doc.createElement('div'));
  nodes.className = 'remote-pane';
  const empty = sessionEmptyState(doc);
  const bar = Object.assign(doc.createElement('div'), { slot: 'header-actions', className: 'st-filterBar', hidden: true });
  const caption = doc.createElement('strong');
  const toolbar = Object.assign(doc.createElement('div'), { className: 'st-filterBar' });
  // The one place that says the state of the open session, whatever is shown under it.
  const feedback = doc.createElement('small');
  feedback.setAttribute('role', 'status');
  const clock = doc.createElement('small');
  const work = Object.assign(doc.createElement('div'), { className: 'remote-work' });
  const said = Object.assign(doc.createElement('div'), { className: 'remote-state' });
  said.append(work, feedback, ' ', clock);
  const about = Object.assign(doc.createElement('div'), { className: 'remote-name' });
  about.append(caption, said);
  const conversation = Object.assign(doc.createElement('section'), { id: 'conversation', hidden: true });
  const tabs = Object.assign(doc.createElement('div'), { className: 'st-contentSwitcher st-contentSwitcher--lg remote-tabs' });
  tabs.setAttribute('role', 'group');
  mainPanel.append(empty.panel, bar, conversation, detail);
  const workspace = Object.assign(doc.createElement('st-chat-code-workspace'), {
    layout: 'embedded', controlled: true, mainId: mainPanel.id, compactBreakpoint: 768, className: 'st-appShell__body',
  });
  list.slot = 'side-pane';
  empty.panel.slot = 'empty';
  detail.slot = 'terminal';
  workspace.append(list, mainPanel);
  root.classList.add('st-appShell__body');
  root.replaceChildren(workspace);

  let connection: BrowserTransport | undefined;
  // The recoveries asked for on this connection and not answered yet, oldest first.
  let recoveryAsked: string[] = [];
  let active: ReturnType<typeof openTerminal> | undefined;
  let chat: ReturnType<typeof sessionChat> | undefined;
  let available = false;
  let pending = 0;
  let pane: 'conversation' | 'terminal' | undefined;
  // The person did something in the terminal before any conversation was known: it stays on screen.
  let kept = false;
  let drawer = false;
  // The card of a request opened the terminal, and the person did nothing there but answer.
  let visit: 'opened' | 'answered' | undefined;
  let homeward: ReturnType<typeof setTimeout> | undefined;
  // The open session left the list. The list names it, until the person opens one.
  let left: { readonly nodeId: string; readonly sid: string; readonly name: string } | undefined;
  let activeRow: { row: CatalogueRow; ch: number; nodeId: string; sid: string } | undefined;
  // Latest validated `conn.state` hint of the live connection (display hint only), and what the page goes by.
  let siteState: ConnState | undefined;
  let lastConnState: ConnState | undefined;
  // The last stop of the owner that this page knows, once a site that serves has said its state.
  let stopAt: number | undefined;
  let heard = false;
  let nextChannel = 2;
  let scope = 0;
  let ready = false;
  let disposed = false;
  let unlinkedNotified = false;
  let reconnectAttempt = 0;
  let cancelReconnect: (() => void) | undefined;
  let announce: ReturnType<typeof setTimeout> | undefined;
  // The site had time to name its workstations. While it holds, it names none.
  const settle = () => { if (ready && !catalogue.announced && (!lastConnState || serves(lastConnState))) { catalogue.settle(); syncPane(); } };
  const awaitNames = () => {
    clearTimeout(announce);
    announce = setTimeout(settle, ANNOUNCE_MS);
    (announce as { unref?: () => void }).unref?.();
  };
  const win = doc.defaultView;
  const schedule = options.schedule ?? defaultSchedule;
  const catalogue = catalogueView(nodes, open);
  /** The workstation of the open session, and under no name the one that is missed when none is there. */
  const absent = absences(() => syncPane());
  const absence = (nodeId: string) => catalogue.announced ? absent.told(nodeId) : undefined;
  const drafts = draftBook();
  const wideQuery = typeof win?.matchMedia === 'function' ? win.matchMedia('(min-width: 48rem)') : undefined;
  const isWide = () => wideQuery ? wideQuery.matches : (win?.innerWidth ?? 0) >= 768;
  const syncPane = () => {
    const hint = lastConnState;
    // A stop or a quarantine: the card at the top of the page says it, with its way out. Nothing repeats it here.
    const closed = hint !== undefined && hasRestrictiveLatch(hint.latches);
    const resuming = hint !== undefined && resumes(hint);
    // A site that holds cut its workstations itself, and a cut of this page says nothing of them.
    if (ready && (closed || resuming)) absent.see([]);
    else if (ready && catalogue.announced) {
      absent.see([...(catalogue.linked ? [] : ['']), ...(activeRow && catalogue.away(activeRow.nodeId) ? [activeRow.nodeId] : [])]);
    }
    // The commands are only for what is said: beside a session, its terminal says it.
    const missing = activeRow ? active?.absent() : absence('');
    catalogue.hush(closed || resuming);
    workspace.dataset.hasSessions = String(catalogue.available);
    empty.update(ready && !activeRow && !closed && (resuming ? !catalogue.size : catalogue.announced), missing, catalogue.available, resuming);
    if (ready && !activeRow && !closed && !resuming && !catalogue.linked && !unlinkedNotified) {
      unlinkedNotified = true;
      options.onUnlinked?.();
    }
    // An empty list says why by itself. This line speaks for the rows on screen that the site does not confirm. Of a workstation
    // that is gone the empty page speaks, or the open terminal: its rows only say that it is away.
    if (ready && (closed || (resuming && !catalogue.size))) status.textContent = '';
    else if (ready && resuming) setText(status, 'terminal.resuming');
    else if (ready && left && (catalogue.linked || !catalogue.size)) {
      const row = catalogue.row(left.nodeId, left.sid);
      setText(status, row && openable(row) ? 'sessions.replaced' : 'sessions.gone', { name: left.name });
    } else if (ready && (catalogue.announced || !catalogue.size)) status.textContent = '';
    else if (ready) setText(status, 'sessions.loading');
    notice.classList.toggle('st-navShell__body', status.textContent !== '');
    station.textContent = station.title = catalogue.station;
    list.hidden = Boolean(active) && !isWide() && !drawer;
    bar.hidden = !active;
    const dual = isWide() && (win?.innerWidth ?? 0) >= 1200;
    const state = active?.snapshot();
    const capture = state?.refused ? undefined : chat?.captureNotice;
    const captureView = Boolean(capture);
    const chatFirst = captureView || (lastConnState?.controlFromSiteSession === true && !chat?.none);
    const current = pane ?? (available || chatFirst ? 'conversation' : 'terminal');
    conversation.hidden = !active || ((!dual || captureView) && current === 'terminal');
    detail.hidden = !active || (current === 'conversation' && (chatFirst || !dual || pane !== undefined));
    mainPanel.dataset.split = String(!detail.hidden && !conversation.hidden);
    mainPanel.inert = drawer && !isWide();
    sessions.root.hidden = isWide();
    dismiss.hidden = !drawer || isWide();
    tabs.hidden = dual || chatFirst;
    const session = catalogue.current();
    const showWorkstation = captureView || Boolean(available && session?.agent && session.agent !== 'Claude');
    const needsTerminal = state?.unsure || (available && session?.state === 'waiting' && !pending);
    toggle.hidden = chatFirst ? detail.hidden && !showWorkstation && !needsTerminal : !dual;
    toggle.classList.toggle('remote-way', chatFirst && showWorkstation);
    for (const { view, tab } of views) {
      tab.setAttribute('aria-pressed', String(view === current));
      tab.classList.toggle('st-contentSwitcher__option--selected', view === current);
    }
    setText(toggle, chatFirst ? (detail.hidden ? (showWorkstation ? 'pane.viewWorkstation' : 'chat.ask.terminal') : 'pane.conversation') :
      detail.hidden ? 'pane.terminal' : 'pane.hideTerminal');
    // Above the conversation, what the session does, as long as its terminal says nothing but who has control.
    const doing = !capture && detail.hidden && state?.resting && session?.state !== 'unknown' ? session?.state : undefined;
    const label = doing ? statusLabels(doc)[doing] : '';
    // The sign of a session at work moves: it is drawn once.
    if (work.textContent !== label) {
      work.replaceChildren(...doing ? [sign(doc, statusTones[doing], statusSigns[doing]), Object.assign(doc.createElement('span'), { textContent: label })] : []);
    }
    feedback.classList.toggle('st-visually-hidden', doing !== undefined && !chatFirst);
    // Beside its conversation a phone shows only the ways out of this bar. Here they are all of its buttons.
    const terminalOnly = state?.mapped && conversation.hidden && chat?.none;
    const came = kept && available && conversation.hidden;
    const normalStatus = [(!chatFirst || !available || !detail.hidden || state?.ended || state?.refused) && state?.status,
      terminalOnly && t(doc, 'pane.terminalOnly'), came && t(doc, 'pane.chatReady'),
      (!chatFirst || !detail.hidden) && pending && t(doc, 'pane.pending', { count: pending })].filter(Boolean).join(' · ');
    const words = capture ? (conversation.hidden ? t(doc, capture) : '') : normalStatus;
    if (feedback.textContent !== words) feedback.textContent = words;
    caption.textContent = caption.title = session?.title ?? '';
    active?.renamed();
    Object.assign(workspace, { activeId: activeRow && 'view-' + activeRow.ch, sessionActionDisabled: !state?.canAcquire && !state?.canRelease,
      sessionActionLabel: t(doc, state?.epoch && !state.unsure ? 'control.release' : state?.take ?? 'control.take'), activePane: current, terminalOpen: !detail.hidden, sidePaneOpen: !list.hidden,
      pendingCount: pending, locale: localeOf(doc), title: caption.textContent });
    active?.visibilityChanged();
  };
  function intent(type: string, detail: object) {
    workspace.dispatchEvent(new doc.defaultView!.CustomEvent(type, { detail, bubbles: true, composed: true }));
  }
  /**
   * What the card of a request opened closes once it has its answer. Not at once: the person sees that it was taken,
   * and a finger that goes on tapping keys meets no button of the conversation.
   */
  function turnBack(again = false) {
    const done = visit === 'answered' && chat?.settled && !active?.snapshot().unsure;
    if (again || !done) { clearTimeout(homeward); homeward = undefined; }
    if (done) homeward ??= setTimeout(() => {
      const held = detail.contains(doc.activeElement);
      intent('st-pane-change', { pane: 'terminal', open: false });
      if (held) chat?.read();
    }, BACK_MS);
  }
  /** Whoever began something in the terminal goes on there: a conversation that is known later says so, and takes nothing away. */
  function stay() {
    if (!active || available || pane) return;
    pane = 'terminal';
    kept = true;
  }
  for (const sign of ['pointerdown', 'wheel', 'keydown', 'input', 'click']) detail.addEventListener(sign, stay, { capture: true, passive: true });
  const sessions = iconButton(bar, 'back', 'sessions.back', () => intent('st-pane-change', { pane: 'sessions', open: true }));
  sessions.root.classList.add('remote-back');
  const dismiss = action(header, 'sessions.close', () => intent('st-pane-change', { pane: 'sessions', open: false }), 'ghost');
  const views = (['conversation', 'terminal'] as const).map((view) => {
    const tab = Object.assign(doc.createElement('button'), { type: 'button', className: 'st-contentSwitcher__option' });
    setText(tab, `pane.${view}`);
    tab.setAttribute('aria-controls', view === 'terminal' ? detail.id : conversation.id);
    tab.addEventListener('click', () => intent('st-pane-change', { pane: view, open: true }));
    tabs.append(tab);
    return { view, tab };
  });
  // Where both have their place side by side, only the terminal comes and goes.
  const toggle = action(bar, 'pane.hideTerminal', () => intent('st-pane-change', { pane: 'terminal', open: detail.hidden }));
  toggle.setAttribute('aria-controls', detail.id);
  // The name and the state each have their line, also while they say nothing: the buttons under them stay under the finger.
  bar.append(sessions.root, about, tabs, toolbar, toggle, empty.guide);
  workspace.addEventListener('st-pane-change', event => {
    const change = (event as CustomEvent).detail;
    if (!active || typeof change?.open !== 'boolean') return;
    visit = undefined;
    turnBack();
    if (change.pane === 'sessions') {
      drawer = change.open;
      syncPane();
      (drawer ? list.querySelector<HTMLElement>('[aria-current]') ?? dismiss : sessions.button).focus();
    } else if (change.pane === 'terminal' || change.pane === 'conversation') {
      const show = change.pane === 'terminal' ? change.open : !change.open;
      kept = false;
      const opensBesideChat = !chat?.captureNotice && lastConnState?.controlFromSiteSession !== true &&
        isWide() && (win?.innerWidth ?? 0) >= 1200;
      pane = show ? opensBesideChat ? undefined : 'terminal' : 'conversation';
      syncPane();
    }
  });
  workspace.addEventListener('st-session-action', event => {
    const { id, action } = (event as CustomEvent).detail ?? {};
    if (!id || id !== (workspace as HTMLElement & { activeId?: string }).activeId) return;
    if (action === 'take') { stay(); active?.acquire(); }
    if (action === 'release') active?.release();
  });
  list.addEventListener('keydown', event => {
    if (!drawer || isWide()) return;
    if (event.key === 'Escape') { drawer = false; syncPane(); sessions.button.focus(); }
    if (event.key !== 'Tab') return;
    const stops = [...list.querySelectorAll<HTMLElement>('button, [tabindex]')]
      .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
    if (doc.activeElement === (event.shiftKey ? stops[0] : stops.at(-1))) {
      event.preventDefault();
      (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
    }
  });
  wideQuery?.addEventListener('change', syncPane);
  win?.addEventListener('resize', syncPane);
  // Back on this page or on the network: do not sit out the rest of the wait. This try can come before the network answers,
  // and so can the one that is on its way already: the waits that follow begin again at the shortest.
  const wake = () => {
    if (doc.visibilityState === 'hidden') return;
    reconnectAttempt = 0;
    if (cancelReconnect) connectSocket(false, true);
  };
  doc.addEventListener('visibilitychange', wake);
  win?.addEventListener('online', wake);
  const clearReconnect = () => { cancelReconnect?.(); cancelReconnect = undefined; };

  const send: BrowserTransport['send'] = (record) => {
    if (ready && connection?.send(record)) return true;
    disconnect();
    return false;
  };

  function open(nodeId: string, row: CatalogueRow) {
    const now = active?.snapshot();
    const stopped = lastConnState?.latches.killed === true;
    // A terminal that closed says to open it again from here. While everything is stopped, its row only leads back to it.
    const back = activeRow?.nodeId === nodeId && activeRow.sid === row.sid && (stopped || (!now?.ended && !now?.refused));
    if (!back && (!ready || stopped || !row.operable || row.excluded || row.instanceStatus === 'revoked')) return;
    drawer = false;
    syncPane();
    if (back) { sessions.button.focus(); return; }
    left = undefined;
    const ch = nextChannel++;
    if (active) closeTerminal();
    const current = activeRow = { row, ch, nodeId, sid: row.sid };
    catalogue.setActive({ nodeId, row });
    const draft = drafts.of(nodeId, row);
    detail.hidden = false;
    active = openTerminal(detail, {
      ch, nodeId, sid: row.sid, title: () => catalogue.current()?.title ?? '', send, draft: draft.terminal,
      nextChannel: () => current.ch = nextChannel++,
      terminal: options.terminal ?? createXterm, stopIfIncarnation: options.stopIfIncarnation,
      close: closeTerminal, reconnect: renew, clock, forget: () => drafts.forget(nodeId, row.sid),
      reopen: () => open(nodeId, catalogue.row(nodeId, row.sid) ?? row),
      getConnState: () => lastConnState, away: () => catalogue.away(nodeId), toolbar,
      absence: () => absence(nodeId),
      sessionAction(action) {
        if (activeRow !== current || drawer) return;
        intent('st-session-action', { id: (workspace as HTMLElement & { activeId?: string }).activeId, action });
      },
      focusChat() {
        if (conversation.hidden || !available || !chat) return false;
        chat.focus();
        return true;
      },
      questions: () => chat?.questions,
      acted(answer) {
        if (visit) visit = answer ? 'answered' : undefined;
        turnBack(true);
      },
    });
    chat = sessionChat(conversation, {
      terminal: active, sid: row.sid, fetcher: options.fetchImpl ?? globalThis.fetch.bind(globalThis), draft: draft.conversation,
      agent: () => catalogue.current()?.agent ?? '',
      waiting: () => catalogue.current()?.state === 'waiting',
      answer() {
        if (activeRow !== current) return;
        const opens = detail.hidden;
        intent('st-pane-change', { pane: 'terminal', open: true });
        active?.answer();
        if (opens) visit = 'opened';
      },
      panes(supported, count) {
        available = supported;
        pending = count;
        catalogue.setRequests(count);
        syncPane();
        turnBack();
      },
    });
    syncPane();
    (isWide() ? toolbar.querySelector('button') : sessions.button)?.focus();
    active.start();
  }

  function closeTerminal() {
    const row = activeRow;
    activeRow = undefined;
    chat?.dispose();
    chat = undefined;
    pane = undefined;
    available = drawer = kept = false;
    pending = 0;
    visit = undefined;
    turnBack();
    toolbar.replaceChildren();
    if (ready) active?.release();
    active?.dispose();
    active = undefined;
    catalogue.setActive(undefined);
    detail.hidden = true;
    syncPane();
    if (ready && row) send({ t: 'term.close', ch: row.ch, sid: row.sid });
    if (row && !catalogue.focus(row.nodeId, row.sid)) title.focus();
  }

  function scheduleReconnect() {
    if (disposed || !options.autoReconnect || cancelReconnect) return;
    const wait = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt++, RECONNECT_DELAYS_MS.length - 1)];
    const delay = doc.visibilityState === 'hidden' ? wait : Math.min(wait, SEEN_DELAY_MS);
    setText(status, 'link.retryIn', { seconds: Math.round(delay / 1000) });
    cancelReconnect = schedule(delay, () => { cancelReconnect = undefined; connectSocket(false, true); });
  }

  function disconnect(closeCode?: number) {
    scope++;
    ready = false;
    clearTimeout(announce);
    clearReconnect();
    const previous = connection;
    connection = undefined;
    previous?.close();
    const preserveTerminal = !disposed && Boolean(options.autoReconnect);
    const authClose = closeCode !== undefined && AUTH_CLOSE_CODES.has(closeCode);
    catalogue.clear(preserveTerminal);
    syncPane();
    if (preserveTerminal) active?.suspend();
    else active?.disconnected();
    reconnect.hidden = false;
    if (preserveTerminal) {
      if (authClose) {
        setText(status, 'session.checking');
      } else {
        scheduleReconnect();
      }
      options.onConnectionState?.('reconnecting', { closeCode, authClose });
    } else {
      setText(status, 'link.closed');
      options.onConnectionState?.('closed', { closeCode, authClose });
    }
  }

  function retireConnection(preserveTerminal = false) {
    const previous = connection;
    const row = ready ? activeRow : undefined;
    ready = false;
    clearTimeout(announce);
    connection = undefined;
    // The hint belongs to the old connection; a fresh one arrives on the new socket.
    siteState = lastConnState = undefined;
    if (!preserveTerminal) {
      heard = false;
      stopAt = undefined;
      left = undefined;
      drafts.clear();
      closeTerminal();
      catalogue.clear(false);
      if (row) previous?.send({ t: 'term.close', ch: row.ch, sid: row.sid });
    } else {
      catalogue.clear(true);
    }
    previous?.close();
  }

  /** This page slept through a stop and its lift: only the time of the last stop still tells it. */
  function sleptThrough(hint: ConnState): boolean {
    const at = hint.lastStop?.reason === 'owner-kill' ? hint.lastStop.at : undefined;
    // Just after a start the site has not read it yet: only a site that serves knows the last one.
    const missed = serves(hint) && heard && at !== undefined && at !== stopAt;
    if (at !== undefined && (serves(hint) || hint.latches.killed)) stopAt = at;
    heard ||= serves(hint);
    return missed;
  }

  /** Goes by what the site says of itself, and first by a stop of this page that the site does not say yet. */
  function follow() {
    const hint = options.stopping?.() ? stoppedHere(siteState) : ready ? siteState : undefined;
    // Without a link or a word of the site, only a stop of this page says something.
    if (!hint) return;
    const previous = lastConnState;
    lastConnState = hint;
    // The names were waited for in vain while everything was closed here.
    if (previous && !serves(previous) && serves(hint) && !catalogue.announced) awaitNames();
    const stopped = sleptThrough(hint) || hint.latches.killed;
    syncPane();
    // Every hint re-evaluates the write controls (grant held / lease expiry).
    active?.hintUpdated();
    if (stopped) active?.restrict('killed');
    else if (hint.latches.quarantined) active?.restrict('node-quarantined');
    if (hasRestrictiveLatch(hint.latches)) {
      // r4 (M8), edge-detected: a re-emit of the same latched state (e.g. an unrelated
      // relevant change in the same latched state) is not a transition and must not
      // cancel a pending recovery targeting that latch. Cancel only when a latch
      // newly sets or the captured state generation changes under a pending record.
      const latchChanged = !previous || previous.latches.killed !== hint.latches.killed ||
        previous.latches.quarantined !== hint.latches.quarantined;
      const generationChanged = previous?.stateGeneration != null && hint.stateGeneration != null &&
        previous.stateGeneration !== hint.stateGeneration;
      if (latchChanged || generationChanged) options.onRestrictiveTransition?.(hint);
      return;
    }
    // r4 (M8): a state-generation change or a dropped controlGrant invalidates grants,
    // ceremonies and leases on this connection (§4.3.8) — write controls disable now.
    const grantDropped = previous?.controlGrant === true && hint.controlGrant === false;
    const generationChanged = previous?.stateGeneration !== undefined &&
      hint.stateGeneration !== undefined && hint.stateGeneration !== previous.stateGeneration;
    if (grantDropped || generationChanged) active?.grantRevoked();
    if (serves(hint) && !(previous && serves(previous))) active?.served();
  }

  function connectSocket(resetBackoff: boolean, preserveTerminal = false) {
    if (disposed) return;
    clearReconnect();
    if (resetBackoff) reconnectAttempt = 0;
    // The caller switches its cookie-backed session before requesting a fresh socket.
    const current = ++scope;
    retireConnection(preserveTerminal);
    catalogue.load();
    nextChannel = preserveTerminal && activeRow ? Math.max(nextChannel, activeRow.ch + 1) : 2;
    reconnect.hidden = true;
    syncPane();
    setText(status, 'link.connecting');
    options.onConnectionState?.('connecting');
    const credit = receiveWindow(1, send);
    // Browser-like transports deliver lifecycle callbacks after connect returns.
    try {
      connection = (options.connect ?? connectBrowser)({
        open() {
          if (current !== scope || ready) return;
          ready = true;
          recoveryAsked = [];
          unlinkedNotified = false;
          reconnectAttempt = 0;
          clearReconnect();
          status.textContent = '';
          syncPane();
          awaitNames();
          options.onConnectionState?.('live');
          credit.grant();
          if (options.stopping?.()) follow();
          if (preserveTerminal) active?.resume();
        },
        frame(frame, bytes) {
          if (current !== scope || !ready) return;
          if (frame.t === 'conn.state') {
            // r3b/r4: the browser reads the latch set (never a scalar state); the hint is display-only.
            const hint = readConnStateHint(frame);
            if (!hint) return;
            // The credit granted at open was discarded while restricted; grant again so the broker publishes.
            if (siteState?.mode === 'restricted' && hint.mode === 'full') credit.grant();
            siteState = hint;
            options.onConnectionState?.('live', { connState: hint });
            follow();
            return;
          }
          if (frame.t === 'ctl.recover.state') {
            // One answer for each request, in order: only the answer to the last one counts.
            if (frame.op !== recoveryAsked[0]) return;
            recoveryAsked.shift();
            if (recoveryAsked.length > 0) return;
            const challenge = frame.state === 'refused' ? null : readRecoveryChallenge(frame);
            if (challenge) options.onRecoverChallenge?.(challenge);
            else options.onRecoverRefused?.(typeof frame.reason === 'string' ? frame.reason : undefined);
            return;
          }
          if (frame.ch !== 1) {
            active?.receive(frame);
          } else if (frame.t === 'cat.snapshot.part' || frame.t === 'cat.snapshot.end' || frame.t === 'cat.delta') {
            if (!catalogue.receive(frame)) return disconnect();
            if (frame.t !== 'cat.snapshot.part') {
              if (activeRow?.nodeId === frame.nodeId && catalogue.away(frame.nodeId)) {
                // An empty list without a workstation says nothing about the session.
                active?.hold();
              } else if (activeRow?.nodeId === frame.nodeId) {
                const currentRow = catalogue.row(frame.nodeId, activeRow.sid);
                const { row } = activeRow;
                if (!currentRow || !openable(currentRow) ||
                    currentRow.generation !== row.generation || currentRow.incarnation !== row.incarnation ||
                    currentRow.shareRevision !== row.shareRevision) {
                  left = { nodeId: frame.nodeId, sid: activeRow.sid, name: caption.textContent! };
                  drafts.forget(frame.nodeId, activeRow.sid);
                  closeTerminal();
                } else active?.back();
                chat?.changed();
              }
              syncPane();
            }
            credit.consumed(bytes);
          } else {
            disconnect();
          }
        },
        close(info) { if (current === scope) disconnect(info?.code); },
      });
    } catch {
      disconnect();
    }
  }

  function switchTenant() { connectSocket(true, false); }

  title.tabIndex = -1;
  switchTenant();
  return {
    switchTenant,
    reconnect: renew,
    /** The person has stopped everything, or the site has said what became of it. */
    stopChanged: follow,
    // This answer took a longer way than the list of the workstations: without one now, there is none.
    setSiteConnection(site: Partial<SiteConnection>) { empty.setSiteConnection(site); settle(); },
    localize() {
      catalogue.localize();
      active?.localize();
      localizeTexts(root);
      syncPane();
    },
    visibilityChanged() { active?.visibilityChanged(); },
    resumeReconnect() {
      if (!disposed && !ready && !connection) scheduleReconnect();
    },
    // §2.4 frozen recovery contract, phase 1: ask for a recovery challenge on the live socket.
    requestRecovery(op: RecoveryOp): boolean {
      if (!isRecoveryOp(op)) return false;
      if (!send({ t: 'ctl.recover', ch: 0, op })) return false;
      recoveryAsked.push(op);
      return true;
    },
    dispose() {
      disposed = true;
      scope++;
      clearReconnect();
      absent.dispose();
      wideQuery?.removeEventListener('change', syncPane);
      win?.removeEventListener('resize', syncPane);
      doc.removeEventListener('visibilitychange', wake);
      win?.removeEventListener('online', wake);
      retireConnection();
      catalogue.dispose();
      options.onConnectionState?.('closed');
      root.replaceChildren();
    },
  };
}
