import type { BrowserFrame } from '../../broker/protocol.ts';
import type { ModelSettings } from '../chat/contract.ts';
import type { CatalogueRow } from '../../catalogue/read-model.ts';
import type { ConnStateHint } from './conn-state.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { defineElements } from '../ds/elements.ts';
import { sign } from '../ds/icons.ts';
import { localeOf, localizeTexts, setActionText, setLabel, setText, t } from '../i18n/text.ts';
import { action, confirmation } from '../session-controls/view.ts';
import type { RecoveryChallenge } from '../step-up/port.ts';
import { readRecoveryChallenge } from '../step-up/port.ts';
import { openTerminal } from '../terminal/view.ts';
import { conversationParser } from '../terminal/xterm.ts';
import type { MountTerminal } from '../terminal/xterm.ts';
import { hasRestrictiveLatch, isRecoveryOp, readConnStateHint, resumes, serves, stoppedHere } from './conn-state.ts';
import type { RecoveryOp } from './conn-state.ts';
import { AUTH_CLOSE_CODES, connectBrowser, receiveWindow } from './transport.ts';
import type { BrowserTransport, ConnectBrowser } from './transport.ts';
import { absences } from './absence.ts';
import { openable, statusLabels, statusSigns, statusTones } from './rows.ts';
import { markTool } from './pane.ts';
import { catalogueView } from './view.ts';
import { draftBook, sessionDigest, type KeptDrafts } from '../chat/drafts.ts';
import type { ConversationHandle } from '../chat/contract.ts';
import { mountShell } from '#remote-shell';
import type { Shortcut } from '../shell/Shell.svelte.js';
import type { ShellMount } from '#remote-shell';
import { sessionEmptyState } from './empty.ts';
import { phonePanel } from './phone.ts';

export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const;
/** The longest of these waits while the person looks at the page. */
const SEEN_DELAY_MS = 4_000;
/** The site names the workstations it knows right after the connection. A silence as long means none. */
export const ANNOUNCE_MS = 1_500;
/** What the site takes as the name of a workstation in a request of the phone. */
const NODE_ID = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;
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
  shell?: ShellMount;
  modelSettings?(nodeId: string, share: CatalogueRow): ModelSettings | undefined;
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
  /** Persistent kept drafts for installed apps. */
  keptDrafts?: KeptDrafts;
}

const defaultSchedule = (delayMs: number, callback: () => void) => {
  const timer = setTimeout(callback, delayMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

export function mountRemote(root: HTMLElement, options: RemoteOptions = {}) {
  const doc = root.ownerDocument;
  defineElements(doc.defaultView!);
  const shell = options.shell ?? mountShell(root);
  const { list, nodes, body: workspace, mainPanel, conversation } = shell;
  const title = doc.createElement('h1');
  title.id = 'session-list-heading';
  title.className = 'st-visually-hidden';
  setText(title, 'pane.title');
  const header = Object.assign(doc.createElement('div'), { className: 'st-navShell__header' });
  // Next to the title, on its line: a name that comes or goes moves nothing.
  const station = Object.assign(doc.createElement('small'), { className: 'remote-station', dir: 'auto' });
  header.append(title, station);
  const status = Object.assign(doc.createElement('p'), { className: 'st-navShell__subtitle' });
  status.setAttribute('role', 'status');
  // Use the shared channel controller off the page. Only the conversation mounts here.
  const detail = doc.createElement('div');
  detail.hidden = true;
  const renew = () => { connectSocket(true, Boolean(options.autoReconnect)); };
  const reconnect = action(list, 'link.reconnect', renew);
  reconnect.hidden = true;
  const notice = Object.assign(doc.createElement('div'), { className: 'st-filterBar' });
  notice.append(status, reconnect);
  /** A text whose session closed. It goes to no other one by itself: it says where it comes from, and the person copies it. */
  const returnedTexts = new Map<string | Promise<string>, HTMLElement>();
  function giveBack(text: string, name: string, digest?: string | Promise<string>) {
    if (digest && returnedTexts.has(digest)) return;
    const store = options.keptDrafts;
    const item = Object.assign(doc.createElement('div'), { className: 'remote-text' });
    const from = item.appendChild(Object.assign(doc.createElement('p'), { className: 'st-navShell__subtitle' }));
    from.setAttribute('role', 'status');
    setText(from, 'empty.textOf', { name });
    const dismiss = () => {
      if (digest) {
        const drop = (key: string) => {
          store?.remove(key, text);
          if (drafts.dismiss(key, text)) chat?.changed();
        };
        if (typeof digest === 'string') drop(digest);
        else void digest.then(drop, () => {});
        returnedTexts.delete(digest);
      }
      item.remove();
      syncPane();
    };
    const restore = action(item, 'chat.takeBack', async () => {
      if (digest && !store?.isActive()) return;
      try { await doc.defaultView!.navigator.clipboard.writeText(text); dismiss(); }
      catch { setText(from, 'empty.textKept', { name }); }
    });
    setLabel(restore, 'chat.takeBackLabel');
    setActionText(action(item, null, dismiss), 'empty.dismissText');
    if (digest) returnedTexts.set(digest, item);
    notice.append(item);
  }
  list.prepend(header, notice);
  const empty = sessionEmptyState(doc, id => {
    if (catalogue.repository()?.choices.some(choice => choice.id === id)) catalogue.openEntry(id);
  });
  const bar = Object.assign(doc.createElement('div'), { slot: 'header-actions', className: 'st-filterBar', hidden: true });
  const caption = doc.createElement('strong');
  const subject = doc.createElement('span');
  const work = Object.assign(doc.createElement('span'), { className: 'remote-work' });
  const about = Object.assign(doc.createElement('div'), { className: 'remote-name' });
  about.append(caption, subject, work);
  let named = '';
  mainPanel.prepend(empty.panel, bar);
  mainPanel.tabIndex = -1;
  Object.assign(workspace, {
    layout: 'embedded', controlled: true, mainId: mainPanel.id, compactBreakpoint: 768, className: 'st-appShell__body',
  });
  list.slot = 'side-pane';
  empty.panel.slot = 'empty';

  let connection: BrowserTransport | undefined;
  // The recoveries asked for on this connection and not answered yet, oldest first.
  let recoveryAsked: string[] = [];
  let active: ReturnType<typeof openTerminal> | undefined;
  let chat: ConversationHandle | undefined;
  let available = false;
  let pending = 0;
  let drawer = false;
  let collapsed = false;
  let phoneClosed = false;
  let lastTarget: Shortcut = 'portfolios';
  let opener: HTMLElement | undefined;
  // The open session left the list. The list names it, until the person opens one.
  let left: { readonly nodeId: string; readonly sid: string; readonly name: string } | undefined;
  let autoSelect = true;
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
  const settle = () => { if (ready && !catalogue.announced && (!lastConnState || serves(lastConnState))) { catalogue.settle(); reconcileKept(); syncPane(); } };
  const awaitNames = () => {
    clearTimeout(announce);
    announce = setTimeout(settle, ANNOUNCE_MS);
    (announce as { unref?: () => void }).unref?.();
  };
  const win = doc.defaultView;
  const schedule = options.schedule ?? defaultSchedule;
  const catalogue = catalogueView(nodes, open, showRepository, shell);
  const phone = phonePanel(doc, options.fetchImpl ?? globalThis.fetch.bind(globalThis), () => syncPane());
  /** In the bar only while the share of the open session can be withdrawn from here. */
  const withdrawal = Object.assign(doc.createElement('div'), { className: 'remote-withdrawal' });
  const stopSharing = action(withdrawal, 'phone.shared.action', () => {
    if (phone.ready) confirmStop.show('phone.confirmStop');
  });
  setLabel(stopSharing, 'phone.shared.stopLabel');
  /** Its open session closes with its share. The answer is read above the list. */
  const confirmStop = confirmation(withdrawal, 'phone.shared', () => {
    if (!phone.ready || !activeRow?.row.shareRevision) return;
    void phone.withdraw([[activeRow.sid, activeRow.row.shareRevision]]).then(didRun => {
      if (!didRun) return;
      if (list.hidden && list.contains(phone.panel)) showPane('portfolios', phone.focus);
      else phone.focus();
    });
  }, () => stopSharing.focus());
  /** The workstation of the open session, and under no name the one that is missed when none is there. */
  const absent = absences(() => syncPane());
  const absence = (nodeId: string) => catalogue.announced ? absent.told(nodeId) : undefined;
  const drafts = draftBook((text, from, digest) => giveBack(text, catalogue.source(from), digest), {
    kept: options.keptDrafts,
    titleOf: (from) => catalogue.source(from),
    onHydrate: () => { chat?.changed(); },
  });
  const rowDigests = new WeakMap<CatalogueRow, Promise<string>>();
  let reconcileSeq = 0;
  function reconcileKept() {
    const store = options.keptDrafts;
    const seq = ++reconcileSeq;
    if (!store?.isActive() || !store.list().length) return;
    const { rows, complete } = catalogue.keptRows();
    let failed = false;
    void Promise.all(rows.map(async ({ nodeId, row }) => {
      let digest = rowDigests.get(row);
      if (!digest) {
        digest = sessionDigest(nodeId, row);
        rowDigests.set(row, digest);
      }
      try { return { nodeId, row, digest: await digest }; }
      catch {
        if (rowDigests.get(row) === digest) rowDigests.delete(row);
        failed = true;
        return null;
      }
    }))
      .then((resolved) => {
        if (disposed || seq !== reconcileSeq || !store.isActive()) return;
        const byDigest = new Map<string, { nodeId: string; row: CatalogueRow; digest: string }>();
        for (const entry of resolved) if (entry) byDigest.set(entry.digest, entry);
        let hydrated = false;
        let returned = false;
        for (const record of store.list()) {
          const match = byDigest.get(record.digest);
          if (match && openable(match.row)) {
            const notice = returnedTexts.get(record.digest);
            if (notice) { notice.remove(); returnedTexts.delete(record.digest); returned = true; }
            if (drafts.hydrate(match.nodeId, match.row, record)) hydrated = true;
          } else if (complete && !failed && !returnedTexts.has(record.digest)) {
            giveBack(record.text, record.title || t(doc, 'sessions.unnamed'), record.digest);
            returned = true;
          }
        }
        if (hydrated) chat?.changed();
        if (returned) syncPane();
      });
  }
  const wideQuery = typeof win?.matchMedia === 'function' ? win.matchMedia('(min-width: 48rem)') : undefined;
  const isWide = () => wideQuery ? wideQuery.matches : (win?.innerWidth ?? 0) >= 768;
  /** What scrolls around the panel of the phone: the empty page, or the panel itself above the list. */
  const phoneScroller = () => empty.panel.contains(phone.panel) ? mainPanel : phone.panel;
  const syncPane = () => {
    // Read before anything changes on screen: what is hidden has no focus and no scroll.
    const focused = doc.activeElement as HTMLElement | null, scroll = phoneScroller().scrollTop, asideScroll = list.scrollTop;
    const hint = lastConnState;
    // A stop or a quarantine: the card at the top of the page says it, with its way out. Nothing repeats it here.
    const closed = hint !== undefined && hasRestrictiveLatch(hint.latches);
    const resuming = hint !== undefined && resumes(hint);
    // A site that holds cut its workstations itself, and a cut of this page says nothing of them.
    if (ready && (closed || resuming)) absent.see([]);
    else if (ready && catalogue.announced) {
      absent.see([...(catalogue.linked ? [] : ['']), ...(activeRow && catalogue.away(activeRow.nodeId) ? [activeRow.nodeId] : [])]);
    }
    // Beside a session, its terminal says it.
    const missing = activeRow ? active?.absent() : absence('');
    const repository = !closed && !resuming ? catalogue.repository() : undefined;
    const repositoryPanel = repository && {
      name: repository.name,
      ...(repository.away ? { message: 'repository.away' as const }
        : repository.claims.length > 1 ? { message: 'repository.disputed' as const, choices: repository.choices }
          : { message: repository.rolesReported ? 'repository.unknown' as const : 'repository.roles' as const }),
    };
    catalogue.hush(closed || resuming);
    workspace.dataset.hasSessions = String(catalogue.available);
    const vacant = ready && !activeRow && !closed && (resuming ? !catalogue.size : catalogue.announced);
    empty.update(vacant, missing, catalogue.available, resuming, repositoryPanel);
    const target = catalogue.phoneTarget(activeRow?.nodeId);
    phone.see(ready && hint && serves(hint) && target && NODE_ID.test(target.node) ? { connection: hint.phone, ...target } : undefined, !catalogue.size);
    const place = vacant && !missing && !catalogue.available && !repository && !drawer ? empty.panel : notice;
    const moved = phone.visible && phone.panel.parentElement !== place;
    if (!phone.visible) phone.panel.remove();
    else if (moved) place.append(phone.panel);
    // On a phone, the panel in the empty page has the screen for itself. A pane closed by hand there comes back with the first share.
    const alone = phone.visible && place === empty.panel && !isWide();
    empty.host(alone && !phone.showsAutomaticStart);
    if (alone) phoneClosed = false;
    const bare = alone && !notice.querySelector('.remote-text');
    if (!phone.ready || activeRow?.nodeId !== target?.node || !activeRow?.row.shareRevision) { confirmStop.hide(); withdrawal.remove(); }
    else if (!withdrawal.parentElement) bar.append(withdrawal);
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
    if (isWide() && drawer) {
      drawer = false;
      catalogue.resetSearch();
    }
    list.hidden = isWide() ? collapsed : (Boolean(active || repository) || phoneClosed || bare) && !drawer;
    workspace.dataset.rail = String(isWide() && collapsed);
    workspace.dataset.drawer = String(drawer);
    workspace.dataset.listHidden = String(list.hidden);
    shell.navigate({
      rail: isWide() && collapsed, drawer, show: showPane, close: hidePane,
      portfolios: t(doc, 'pane.navigation'), activity: t(doc, 'pane.decisions'), search: t(doc, 'pane.search'),
      waiting: catalogue.needsAnswer ? t(doc, 'work.waiting') : undefined,
    });
    bar.hidden = !active;
    conversation.hidden = !active;
    mainPanel.inert = drawer && !isWide();
    // Its new place is on screen only now.
    if (moved) {
      if (phone.panel.contains(focused)) focused?.focus({ preventScroll: true });
      phoneScroller().scrollTop = scroll;
      list.scrollTop = asideScroll;
    }
    header.hidden = !station.textContent || drawer;
    const session = catalogue.current();
    const doing = session?.state;
    const label = doing ? statusLabels(doc)[doing] : '';
    if (work.firstElementChild?.getAttribute('aria-label') !== label) {
      work.replaceChildren(...doing ? [sign(doc, statusTones[doing], statusSigns[doing], label)] : []);
    }
    caption.textContent = session?.name ?? '';
    subject.textContent = session?.subject ? ' · ' + session.subject : '';
    about.toggleAttribute('data-repository', session?.repository === true);
    named = caption.textContent + subject.textContent;
    about.title = [named, session?.place].filter(Boolean).join('\n');
    markTool(about, session?.agent);
    active?.renamed();
    Object.assign(workspace, { activePane: 'conversation', sidePaneOpen: !list.hidden,
      pendingCount: pending, locale: localeOf(doc), title: named });
    active?.visibilityChanged();
  };
  function showPane(target: Shortcut, afterFocus?: () => void) {
    lastTarget = target;
    if (!drawer) opener = doc.activeElement as HTMLElement;
    if (!isWide() && !drawer) catalogue.resetSearch();
    shell.header()?.closeMenus();
    if (isWide()) collapsed = false;
    else drawer = true;
    syncPane();
    if (afterFocus) { void Promise.resolve(shell.focusSection(target)).then(afterFocus); return; }
    const row = activeRow;
    if (target !== 'portfolios' || !row) { void shell.focusSection(target); return; }
    // The drawer and section can each schedule initial focus. Restore the active row last.
    const focus = () => {
      if (activeRow === row && !list.hidden && lastTarget === target) catalogue.focus(row.nodeId, row.sid);
    };
    focus();
    void shell.focusSection(target)?.then(focus);
  }

  function hidePane() {
    if (isWide()) collapsed = true;
    else phoneClosed = true;
    drawer = false;
    catalogue.resetSearch();
    syncPane();
    if (isWide()) shell.returnToRail(lastTarget);
    else if (opener?.isConnected && !opener.closest('[hidden]')) opener.focus();
    else shell.chrome.querySelector<HTMLButtonElement>('[aria-haspopup=dialog]')?.focus();
    opener = undefined;
  }
  bar.prepend(about);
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

  function showRepository(key: string) {
    if (!ready || options.stopping?.() || (lastConnState && !serves(lastConnState))) return;
    autoSelect = false;
    left = undefined;
    if (active) closeTerminal(false);
    if (drawer) catalogue.resetSearch();
    drawer = phoneClosed = false;
    catalogue.selectRepository(key);
    syncPane();
    empty.focus();
  }

  function open(nodeId: string, row: CatalogueRow) {
    const fromRepository = empty.panel.contains(doc.activeElement);
    const now = active?.snapshot();
    const stopped = lastConnState?.latches.killed === true;
    // A terminal that closed says to open it again from here. While everything is stopped, its row only leads back to it.
    const back = activeRow?.nodeId === nodeId && activeRow.sid === row.sid && (stopped || (!now?.ended && !now?.refused));
    if (!back && (!ready || stopped || !row.operable || row.excluded || row.instanceStatus === 'revoked')) return;
    if (drawer) catalogue.resetSearch();
    drawer = phoneClosed = false;
    syncPane();
    if (back) {
      if (opener?.isConnected && !isWide()) opener.focus();
      else chat?.read();
      opener = undefined;
      return;
    }
    left = undefined;
    const ch = nextChannel++;
    if (active) closeTerminal();
    const current = activeRow = { row, ch, nodeId, sid: row.sid };
    catalogue.setActive({ nodeId, row });
    const draft = drafts.of(nodeId, row);
    active = openTerminal(detail, {
      ch, nodeId, sid: row.sid, title: () => catalogue.current()?.title ?? '', send, draft: draft.terminal,
      nextChannel: () => current.ch = nextChannel++,
      terminal: options.terminal ?? conversationParser, stopIfIncarnation: options.stopIfIncarnation,
      close: closeTerminal, reconnect: renew, forget: () => drafts.forget(nodeId, row.sid),
      reopen: () => open(nodeId, catalogue.row(nodeId, row.sid) ?? row),
      getConnState: () => lastConnState, away: () => catalogue.away(nodeId),
      absence: () => absence(nodeId),
      focusChat() {
        if (!conversation.hidden && available) chat?.focus();
      },
      questions: () => chat?.questions,
    });
    chat = shell.openConversation({
      terminal: active, sid: row.sid, fetcher: options.fetchImpl ?? globalThis.fetch.bind(globalThis), draft: draft.conversation,
      metadata: () => {
        const session = catalogue.current();
        return { title: session?.title, model: session?.model, settings: options.modelSettings?.(nodeId, row) };
      },
      agent: () => catalogue.current()?.agent ?? '',
      waiting: () => catalogue.current()?.state === 'waiting',
      can() {
        const session = catalogue.current();
        return { ...session?.can, place: session?.place, state: session?.state, label: session && statusLabels(doc)[session.state] };
      },
      panes(supported, count) {
        available = supported;
        pending = count;
        catalogue.setOpen(supported, count);
        syncPane();
      },
    });
    syncPane();
    chat.read();
    active.start();
    if (fromRepository && (!isWide() || !catalogue.focus(nodeId, row.sid))) mainPanel.focus();
  }

  /** The open session closes. Its draft stays only while the same run and share are still listed. */
  function replaced(row: NonNullable<typeof activeRow>, keepDraft = false) {
    left = { nodeId: row.nodeId, sid: row.sid, name: named };
    if (!keepDraft) drafts.forget(row.nodeId, row.sid);
    closeTerminal();
  }
  /** The site can open it before the list shows it. What one of the two does not say is not compared. */
  const opensAnother = (row: CatalogueRow, frame: Extract<BrowserFrame, { t: 'term.opened' }>) =>
    (['generation', 'incarnation', 'shareRevision'] as const).some((name) =>
      row[name] !== undefined && frame[name] !== undefined && String(row[name]) !== String(frame[name]));

  function closeTerminal(restoreFocus = true) {
    const row = activeRow;
    activeRow = undefined;
    if (chat) shell.closeConversation();
    chat = undefined;
    available = drawer = phoneClosed = false;
    pending = 0;
    if (ready) active?.release();
    active?.dispose();
    active = undefined;
    catalogue.setActive(undefined);
    syncPane();
    if (ready && row) send({ t: 'term.close', ch: row.ch, sid: row.sid });
    if (restoreFocus && row && !catalogue.focus(row.nodeId, row.sid)) title.focus();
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
    reconcileSeq++;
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
      phone.clear();
      returnedTexts.clear();
      for (const item of notice.querySelectorAll('.remote-text')) item.remove();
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
    if (hint.latches.killed) phone.clear();
    syncPane();
    // Every hint re-evaluates the write controls (grant held / lease expiry).
    active?.hintUpdated();
    if (stopped) { autoSelect = false; catalogue.forgetSelection(); }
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
            if (frame.t === 'term.opened' && activeRow?.ch === frame.ch && activeRow.sid === frame.sid && opensAnother(activeRow.row, frame)) replaced(activeRow);
            else active?.receive(frame);
          } else if (frame.t === 'cat.snapshot.part' || frame.t === 'cat.snapshot.end' || frame.t === 'cat.delta') {
            if (!catalogue.receive(frame)) return disconnect();
            if (frame.t === 'cat.snapshot.part') reconcileSeq++;
            else {
              if (activeRow?.nodeId === frame.nodeId && catalogue.away(frame.nodeId)) {
                // An empty list without a workstation says nothing about the session.
                active?.hold();
              } else if (activeRow?.nodeId === frame.nodeId) {
                const currentRow = catalogue.row(frame.nodeId, activeRow.sid);
                const { row } = activeRow;
                if (!currentRow ||
                    currentRow.generation !== row.generation || currentRow.incarnation !== row.incarnation ||
                    currentRow.shareRevision !== row.shareRevision) {
                  replaced(activeRow);
                } else if (!openable(currentRow)) replaced(activeRow, true);
                else active?.back();
                chat?.changed();
              }
              // The other sessions that this list has no more, or has under another share.
              drafts.prune(frame.nodeId, (sid) => catalogue.row(frame.nodeId, sid), catalogue.whole(frame.nodeId));
              reconcileKept();
              syncPane();
              if (!activeRow && !options.stopping?.() && (!lastConnState || serves(lastConnState))) {
                const repository = catalogue.repository();
                if (repository) {
                  if (!repository.away && repository.claims.length === 1 && repository.choices.length === 1) catalogue.openEntry(repository.choices[0].id);
                } else if (autoSelect && !drawer && !left && !phone.engaged) {
                  const preferred = catalogue.preferred();
                  if (preferred) open(preferred.nodeId, preferred.row);
                }
              }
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

  function switchTenant() { autoSelect = true; catalogue.forgetSelection(); connectSocket(true, false); }

  title.tabIndex = -1;
  switchTenant();
  return {
    switchTenant,
    reconnect: renew,
    /** The person has stopped everything, or the site has said what became of it. */
    stopChanged: follow,
    // This answer took a longer way than the list of the workstations: without one now, there is none.
    siteAnswered: settle,
    localize() {
      shell.localize();
      catalogue.localize();
      active?.localize();
      localizeTexts(root);
      localizeTexts(phone.panel);
      localizeTexts(withdrawal);
      syncPane();
    },
    visibilityChanged() { active?.visibilityChanged(); },
    hasWaitingText() { return drafts.hasWaiting(); },
    clearDrafts() {
      drafts.clear();
      if (activeRow) closeTerminal(false);
      returnedTexts.clear();
      for (const item of notice.querySelectorAll('.remote-text')) item.remove();
      syncPane();
    },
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
      if (!options.shell) shell.dispose();
    },
  };
}
