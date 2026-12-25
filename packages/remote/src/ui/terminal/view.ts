import type { BrowserFrame, Opened, StepUpPendingFrame } from '../../broker/protocol.ts';
import { stepUpPendingState } from '../../broker/protocol.ts';
import type { Absence } from '../catalogue/absence.ts';
import { serves } from '../catalogue/conn-state.ts';
import type { ConnStateHint } from '../catalogue/conn-state.ts';
import { inputBytes, inputRecords, ordinal, recordBytes } from '../../broker/flow.ts';
import { receiveWindow } from '../catalogue/transport.ts';
import type { BrowserTransport } from '../catalogue/transport.ts';
import type { Draft } from '../chat/drafts.ts';
import { icon } from '../ds/icons.ts';
import { action, confirmation } from '../session-controls/view.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { classifyStepUpRefusal, readStepUpChallenge, readStepUpPending } from '../step-up/port.ts';
import type { StepUpCeremony, StepUpChallenge, StepUpClientPort, StepUpErrorCode, StepUpFlowOutcome } from '../step-up/port.ts';
import { createStepUpPrompt } from '../step-up/prompt.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { localizeTexts, setLabel, setText, shows } from '../i18n/text.ts';
import { mountOpening } from './opening.ts';
import { mountPromptBar } from './prompt-bar.ts';
import type { SendState } from './prompt-bar.ts';
import { refusalOf } from './refusals.ts';
import type { Lock, Refusal } from './refusals.ts';
import { gridOf } from './size.ts';
import { createSubmission, records, RETURN, STOP } from './submission.ts';
import type { Outcome } from './submission.ts';
import type { MountTerminal } from './xterm.ts';

export interface TerminalState {
  readonly mapped: boolean;
  readonly ended: boolean;
  /** The site said no, and why. */
  readonly refused: boolean;
  readonly view?: string;
  readonly epoch?: number;
  readonly writable: boolean;
  readonly canAcquire: boolean;
  readonly canRelease: boolean;
  /** The name of the gesture that gives control. */
  readonly take: MessageKey;
  /** Some input is not confirmed: nothing more leaves before the person has looked at the terminal. */
  readonly unsure: boolean;
  /** Control is there, and the whole screen is still on its way: nothing leaves before it, and nothing waits for it. */
  readonly catchingUp: boolean;
  /** What one tap on « Send » does now, here and in the conversation. */
  readonly send: SendState;
  /** The opening that these lines come from: after another one the screen can ask something else. */
  readonly lines: object | undefined;
  readonly status: string;
  /** The status only says who has control, or why the person has it no more: nothing waits for them, nor for an answer. */
  readonly resting: boolean;
}

/** What the program asks the person now, as the page knows it: one key for each question. */
export interface Questions {
  /** Those that the screen shows. */
  readonly shown: readonly string[];
  readonly all: readonly string[];
  /** The conversation is told again: one more can be on its way. */
  readonly coming: boolean;
  /** Nobody tells the page of a new one: the link of the conversation is cut. */
  readonly cut: boolean;
}

interface Options {
  ch: number;
  /** A channel never used before, for another try. */
  nextChannel(): number;
  nodeId: string;
  sid: string;
  /** The human name of the session, as the list shows it now. */
  title(): string;
  send: BrowserTransport['send'];
  terminal: MountTerminal;
  toolbar?: HTMLElement;
  sessionAction?(action: 'take' | 'release'): void;
  focusChat?(): boolean;
  questions?(): Questions | undefined;
  /** The person answered the program with a key, or did anything else in this terminal. */
  acted?(answer: boolean): void;
  stopIfIncarnation?: StopIfIncarnation;
  stepUp?: StepUpClientPort;
  /** r3 hint (`conn.state`): decides whether the click must open the popup. Display hint only. */
  getConnState?: () => ConnStateHint | undefined;
  /** The list says that the workstation of this terminal is not connected. */
  away?: () => boolean;
  /** What the page says of that workstation while it is gone. */
  absence?: () => Absence | undefined;
  /** What was written here and has not been sent. It outlives this terminal. */
  draft?: Draft;
  /** The session left the site: nothing that was written for it stays. */
  forget?(): void;
  /** Another connection to the site: this terminal opens again on it. */
  reconnect?(): void;
  /** This terminal is over: the same session opens in another one. */
  reopen?(): void;
  /** Where the time of a cut passes. */
  clock?: HTMLElement;
  close(): void;
}

const encoder = new TextEncoder();
const maxInput = 4096;
/** In a text, they act on the program instead of being written in it. Its return comes apart. */
const ACTING = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;
/** The keys that answer a question: a choice or its letter, the way to it, and its end. */
const ANSWER = /^(?:[\dyn \t\r\x1b]|\x1b[[O][A-DZ])$/i;
/** A Ctrl-C alone. From 0.51.0 on, a workstation takes it at any time. */
const isInterrupt = (bytes: Uint8Array) => bytes.length === 1 && bytes[0] === 0x03;
/** The button of each way out. The list has its own. */
const WAYS = { retry: 'terminal.retry', take: 'terminal.retry', reconnect: 'link.reconnect', reload: 'refused.reload' } as const;
/** What the status can say while the person has control. */
const HELD: readonly MessageKey[] = ['control.granted', 'control.unsure', 'control.requesting', 'terminal.inputChecking', 'terminal.resuming', 'terminal.behindKeys', 'terminal.opening'];
/** What the status can say while the terminal is open and nothing goes on with it. */
const RESTING: readonly MessageKey[] = [
  'control.granted', 'control.released', 'control.taken-back', 'control.idle-released', 'control.lease-expired', 'control.clock-jump', 'control.revoked',
];
/** What did not arrive, as the workstation repaired the terminal or as a text was on its way, until the line is over. */
const MISSED: readonly MessageKey[] = ['terminal.inputMissed', 'terminal.interruptRefused', 'terminal.interruptBehind'];
/** What closes the keys, said next to them. */
const CLOSED: readonly MessageKey[] = ['terminal.keys.check', 'terminal.keys.take', 'terminal.keys.wait'];
type ExitReason = NonNullable<Extract<BrowserFrame, { t: 'term.exit' }>['reason']>;
const EXIT_MESSAGES: Readonly<Record<ExitReason, MessageKey>> = {
  killed: 'terminal.closedByStop',
  'node-quarantined': 'refused.node-quarantined',
  'public-key-revoked': 'terminal.keyRevoked',
  'restrictive-pending': 'terminal.restrictionPending',
  'timebox-expired': 'refused.timebox-expired',
  'session-expired': 'terminal.sessionExpired',
  'not-opted-in': 'refused.excluded',
  'stale-incarnation': 'refused.stale-incarnation',
  'opt-out': 'terminal.optOut',
};
/** The ends whose cause passes while the session goes on, and what is still true of the terminal then. */
const PASSING: Partial<Readonly<Record<ExitReason, MessageKey>>> = {
  killed: 'terminal.closedByStop',
  'node-quarantined': 'terminal.closedByQuarantine',
  'restrictive-pending': 'terminal.closedBySite',
  'timebox-expired': 'terminal.closedBySite',
  'session-expired': 'terminal.closedBySite',
};
/** An open the workstation leaves unanswered this long ends in a message and a retry. */
export const OPEN_TIMEOUT_MS = 10_000;
/** An opening that the site refuses for now is asked again by itself after each of these waits, then after the last one again, as long as it takes. */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
/** A workstation whose link broke with the one of its site is back at most this long after. A control lasts 30 s. */
export const AWAY_MS = 47_000;
/** The site keeps the control of a page whose link was cut this long, and lets nobody have it. */
const KEPT_MS = 30_000;
/** A program moves its cursor once it has read what a person wrote: at most this long after. */
const FOLLOW_MS = 1_000;
/** It can draw in several steps, its cursor anywhere between two of them. This long after the last one, it is at its place. */
const REST_MS = 50;

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function openTerminal(parent: HTMLElement, options: Options) {
  const { nodeId, sid, send, stopIfIncarnation, stepUp } = options;
  let ch = options.ch;
  const doc = parent.ownerDocument;
  const view = doc.createElement('section');
  view.className = 'st-panelSection st-card st-chatComposer__body';
  view.setAttribute('aria-labelledby', 'terminal-heading');
  const heading = doc.createElement('h2');
  heading.id = 'terminal-heading';
  heading.className = 'st-panelSection__heading st-typography--h4 st-navItem__title';
  // It has the focus of the terminal while its screen is blank.
  heading.tabIndex = -1;
  const entitle = () => {
    const title = options.title();
    if (heading.textContent !== title) heading.textContent = heading.title = title;
  };
  entitle();
  const header = doc.createElement('header');
  header.className = 'st-panelSection__header';
  header.append(heading);
  const close = action(options.toolbar ?? header, 'terminal.close', options.close, 'ghost');
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  setText(status, 'terminal.opening');
  // The bar says it above the conversation too: it is not said twice.
  status.hidden = options.toolbar !== undefined;
  const clock = options.clock ?? doc.createElement('small');
  clock.hidden = true;
  // A person hears the sentence of a cut, not each second of it.
  clock.setAttribute('aria-hidden', 'true');
  const delivery = doc.createElement('p');
  delivery.setAttribute('role', 'status');
  const outputStatus = doc.createElement('p');
  outputStatus.setAttribute('role', 'status');
  // Why the lines can be mixed up, and what helps.
  const sizeStatus = Object.assign(doc.createElement('p'), { hidden: true });
  sizeStatus.setAttribute('role', 'status');
  const host = doc.createElement('div');
  host.id = 'terminal-output';
  host.setAttribute('role', 'region');
  setLabel(host, 'terminal.output');
  host.tabIndex = -1;
  const screen = Object.assign(doc.createElement('div'), { className: 'remote-screen' });
  screen.append(host);
  const opening = mountOpening(screen, () => { uncover(true); refresh(); }, refresh, giveUp);
  const foot = Object.assign(doc.createElement('div'), { className: 'remote-screen-foot' });
  host.append(foot);
  const end = action(foot, null, goToEnd);
  end.classList.add('remote-screen-end', 'remote-touch');
  end.hidden = true;
  const endName = doc.createElement('span');
  end.append(icon(doc, 'down'), endName);
  const controls = doc.createElement('div');
  controls.className = 'st-filterBar';
  // What became of a text is said next to the field where it was written.
  view.append(header, status, outputStatus, sizeStatus, screen, controls, delivery);
  if (!options.clock) status.after(clock);
  parent.append(view);

  let opened: Opened | undefined;
  let viewRef: string | undefined;
  let revoked = false;
  const listeners = new Set<(state: TerminalState) => void>();
  let mapped = false;
  let resuming = false;
  let epoch: number | undefined;
  let syncing = false;
  // A known loss can arrive before the workstation answers the sync for this epoch.
  let settling: number | undefined;
  let waiting = false;
  // Until then, who holds control can be this page itself, from before a cut of its link.
  let keptUntil = 0;
  let ended = false;
  // What to say of its end once the cause has passed. Without it, only the list opens the session again.
  let after: MessageKey | undefined;
  let disposed = false;
  let uncertain = false;
  // Why the last control ended, unless the person gave it back.
  let lost: MessageKey | undefined;
  let leaving = false;
  // MINOR-5: fires when the held grant lease lapses with no fresh `conn.state` frame,
  // so a stale in-control display cannot outlive the lease while the tab sits idle.
  let grantExpiryCancel: (() => void) | undefined;
  // r4 (M8): set when the connection's grant is invalidated (controlGrant false, lease expiry,
  // restrictive transition, state-generation change). Write controls stay disabled until a
  // fresh acquire grants a new epoch — recovery success never re-enables an old grant.
  let writeFenced = false;
  let paste: Uint8Array | undefined;
  let stopRequest: AbortController | undefined;
  let stepUpRequest: AbortController | undefined;
  // Single-use challenge answered by the first acquire on THIS browser connection; cleared on every drop.
  let challenge: StepUpChallenge | undefined;
  // The ceremony opened synchronously by the current click; only the popup ever sees the ticket.
  let ceremony: StepUpCeremony | undefined;
  // Its popup reads as closed after the handoff: the retries go on, and « Take control » starts over.
  let detached = false;
  // What one tap asked for, to do once control is there: taking control and sending is one gesture.
  let wish: { run(): void; dropped(): void } | undefined;
  // The person came to answer what the program asks, and no key could arrive since.
  let answering = false;
  let afterSeq: number | null = null;
  let receivedSegBytes = 0;
  let recovery: { parts: Uint8Array[]; length: number; through?: number; filled?: boolean } | undefined;
  let applying = false;
  // What the workstation has to send before it takes a key again. 0: nothing. A number: this record, the last one of an
  // opening. Infinity: its word on what is lost, then the whole screen. That word can wait until the program is quiet, and
  // no other output stands for it.
  let behind = 0;
  // This word, or this screen, does not come: the page offers to open the terminal again.
  let stuck = false;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let inSeq = 0;
  let ackThrough = 0;
  // `missed` says that it did not arrive. `lines` is the opening that it left in, and `needs` what a refusal says is still to come there, as in `behind`.
  const pending = new Map<number, { readonly size: number; readonly missed?: MessageKey; readonly lines: typeof opened; readonly needs: number }>();
  let pendingBytes = 0;
  let credit = receiveWindow(ch, send);
  let cancelOpenTimeout: (() => void) | undefined;
  // How many times the opening was asked again by itself since something new could change the answer.
  let tries = 0;
  // The list named this session since the last cut, and since the site last held everything.
  let listed = true;
  // The workstation is away while this page stays connected: the terminal keeps its content.
  let onHold = false;
  let cancelAway: (() => void) | undefined;
  // The site no longer knows this channel, or what it was painting is incomplete.
  let mustRequest = false;
  // The link is back and the site does not serve on it yet: it cannot tell a stop that this page slept through.
  let asleep = false;
  let waitForListing = false;
  let refused: Refusal | undefined;
  let cutAt: number | undefined;
  let ticking: ReturnType<typeof setInterval> | undefined;
  // Nothing dark is on the page before something is written on it.
  let painted = false;
  // How many times the terminal was emptied: what was on its way to it before says nothing of what is there since.
  let emptied = 0;
  const reopen = action(options.toolbar ?? view, 'terminal.retry', () => {
    if (ended) options.reopen?.();
    if ((mapped && !stuck) || ended || disposed) return;
    if (refused?.way === 'reload') { doc.defaultView!.location.reload(); return; }
    if (refused?.way === 'reconnect' && options.reconnect) {
      setText(status, 'link.connecting');
      refresh();
      options.reconnect();
      return;
    }
    tries = 0;
    if (stuck) {
      if (!leaveOpen()) return;
      // Nothing was cut. On a new channel the workstation sends its screen at once, and control is asked for again.
      fenceWrites('control.released');
      lost = undefined;
      dropHalf();
      mapped = false;
      request();
      return;
    }
    endHold();
    // Another try can be on its way: the site forgets it first.
    if (mustRequest || leaveOpen()) request();
  }, 'primary');
  // A phone shows, beside its conversation, only the ways out of this bar: what nothing else on the page gives.
  reopen.classList.add('remote-way');
  reopen.hidden = true;
  if (!options.toolbar) status.after(reopen);

  /** One wait at a time: for the answer to an opening, or before it is asked again. */
  function wait(delay: number, then: () => void) {
    endWait();
    const timer = setTimeout(then, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    cancelOpenTimeout = () => clearTimeout(timer);
  }
  function endWait() {
    cancelOpenTimeout?.();
    cancelOpenTimeout = undefined;
  }

  function settleOpen() {
    endWait();
    if (doc.activeElement === reopen) close.focus();
    reopen.hidden = true;
    stuck = false;
  }

  function uncover(now: boolean) {
    painted = now;
    screen.classList.toggle('remote-screen-blank', !now);
    // What a program wrote last can come here after its end.
    if (now) screen.hidden = false;
  }
  uncover(false);

  /** Nothing is left on the terminal, nor of its opening. */
  function empty() {
    if (host.contains(doc.activeElement)) heading.focus({ preventScroll: true });
    surface.reset();
    emptied++;
    opening.stop();
    uncover(false);
  }

  /** The end of an opening: its screen shows, and has the focus that waited for it. Who went elsewhere meanwhile stays there. */
  function showNow() {
    uncover(true);
    if (shows(status, 'terminal.opening')) note(standing());
    refresh();
    if (doc.activeElement === heading || doc.activeElement === host) focusScreen();
  }

  /** Nothing more of an opening comes, and its end is missing: what came is all that there is to see. */
  function giveUp() {
    // A cut has its own words, and the rest can come after it.
    if (!mapped || onHold) { opening.goOn(); return; }
    opening.stop();
    setText(outputStatus, 'terminal.outputPartial');
    showNow();
  }

  /** This record is on the terminal. An opening shows nothing before the output of now. */
  function arrived(record: { firstSeq: number; lastSeq: number; segLast: boolean }) {
    const first = opening.going;
    if (record.segLast && opened && record.lastSeq >= opened.latestSeq && shows(outputStatus, 'terminal.outputPartial')) outputStatus.textContent = '';
    const caught = behind > 0 && record.segLast && record.lastSeq >= behind;
    if (caught) behind = 0;
    if (!opening.written(record)) return;
    if (first) showNow(); else uncover(true);
    if (caught) refresh();
  }

  /** A cut says since when. */
  function count() {
    cutAt ??= Date.now();
    const seconds = Math.max(0, Math.floor((Date.now() - cutAt) / 1000));
    setText(clock, seconds < 60 ? 'terminal.seconds' : 'terminal.minutes', { count: seconds < 60 ? seconds : Math.floor(seconds / 60) });
    clock.hidden = false;
    ticking ??= setInterval(count, 1000);
    (ticking as unknown as { unref?: () => void }).unref?.();
  }
  function mend() {
    clearInterval(ticking);
    ticking = cutAt = undefined;
    clock.hidden = true;
  }

  /** The site holds everything for now, whatever the cause: it shows nothing more, and gives control to nobody. */
  const paused = () => options.getConnState?.()?.mode === 'restricted';

  /** Says something of the control. During a cut the status speaks of the cut: `standing` says the rest on return. */
  function note(message: MessageKey) {
    if (!onHold) setText(status, message);
  }

  /** What the status says of an open terminal: « You have control » only while a key would arrive, on the output of now. */
  function standing(): MessageKey {
    if (paused()) return 'terminal.resuming';
    if (stuck) return epoch === undefined ? watching() : 'terminal.behindKeys';
    // A control that ended with a cut has nothing to say for itself: its button is there.
    if (epoch === undefined && lost && lost !== 'control.released') return lost;
    if (uncertain) return 'control.unsure';
    if (epoch === undefined) return watching();
    if (syncing) return 'terminal.inputChecking';
    if (repairing()) return 'terminal.resuming';
    if (opening.going) return 'terminal.opening';
    return canType() ? 'control.granted' : 'control.requesting';
  }

  /** The same, for who has no control and asked for none. */
  function watching(): MessageKey {
    return stuck ? 'terminal.behind' : opening.going ? 'terminal.opening' : 'control.released';
  }

  function takeName(): MessageKey {
    if (uncertain) return 'control.checked';
    return lost === 'refused.step-up-required' ? 'control.confirm' : lost ? 'control.takeAgain' : 'control.take';
  }

  function endHold() {
    onHold = false;
    cancelAway?.();
    cancelAway = undefined;
  }

  // Leaves what the site knew of this terminal; the next request opens another channel.
  function leaveChannel() {
    ch = options.nextChannel();
    mustRequest = true;
  }

  /** The same, when the site can still hold it. A late answer never passes for the one to the next request. */
  function leaveOpen(): boolean {
    if (epoch !== undefined) fenceWrites('control.released');
    if (!send({ t: 'term.close', ch, sid })) return false;
    leaveChannel();
    return true;
  }

  /** The next opening asks for all of the output. */
  function startOver() {
    recovery = opened = undefined;
    applying = false;
    afterSeq = null;
    receivedSegBytes = 0;
  }
  /** Half a screen cannot be continued: it starts over on return, and the last one stays in place. */
  function dropHalf() {
    if (recovery || applying) startOver();
  }

  /**
   * The site said no: why, and the one gesture that can help. What is on screen stays. For a reason that can pass, the page
   * asks again without a word, later each time. While the site holds, no reason of it says more than that it resumes.
   */
  function refuse({ say: reason, way }: Refusal, passes = false) {
    endWait();
    // The button is of this refusal now, not of a repair that lasts.
    stuck = false;
    endHold();
    mend();
    if (!mustRequest && !leaveOpen()) return;
    dropHalf();
    submission.lose();
    stopRequest?.abort();
    challenge = undefined;
    cancelStepUp();
    clearStepUpError();
    mapped = waiting = syncing = false;
    const again = passes && !revoked && (way === 'retry' || way === 'take');
    // Nobody controls a terminal that did not open.
    refused = { say: again && paused() ? 'terminal.resuming' : reason, way: way === 'take' ? 'retry' : way };
    setText(status, again && refused.say !== 'terminal.resuming' ? [refused.say, 'refused.again'] : refused.say);
    if (way === 'list') settleOpen(); else {
      setText(reopen, WAYS[way]);
      reopen.hidden = false;
    }
    if (again) wait(RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length - 1)], () => { tries++; request(true); });
    refresh();
  }

  /** Something new can change the answer of the site: what it refused is asked again at once, but not while it holds. */
  function askAgain() {
    if (paused()) return;
    tries = 0;
    if (refused?.way === 'retry' && mustRequest) request();
  }

  /** The site does not refuse any more. What was left on screen meanwhile goes, unless it is continued. */
  function admit() {
    if (refused && !opened) empty();
    refused = undefined;
  }

  /** The terminal stays open, and its control can be asked for again. */
  function loseControl(reason: MessageKey) {
    fenceWrites(reason);
    lost = reason;
    note(reason);
    refresh();
  }

  // The window leaves right behind the open: a workstation with output to replay
  // waits for it before it answers. `quiet`: the page asks by itself, and what it says stays until the answer.
  function request(quiet = false) {
    settling = undefined;
    if (!quiet) {
      refused = undefined;
      settleOpen();
      if (mustRequest && !opened) empty();
      say(opened || asleep ? 'terminal.resuming' : 'terminal.opening');
    }
    // The next word of the site is the answer, also to a person who tries: nothing leaves before it serves.
    if (asleep) { awaitOpen('terminal.resuming'); refresh(); return; }
    mustRequest = false;
    credit = receiveWindow(ch, send);
    resuming = !!opened;
    refresh();
    awaitOpen();
    if (send(opened ? {
      t: 'resume', ch, nodeId, sid, generation: opened.generation, incarnation: opened.incarnation,
      afterSeq, receivedSegBytes, epoch: epoch ?? null, lastAckedInSeq: epoch === undefined ? 0 : ackThrough,
    } : {
      t: 'term.open', ch, nodeId, sid, mode: 'observe', afterSeq, receivedSegBytes, cols: surface.cols, rows: surface.rows,
    })) credit.grant();
  }

  /** An opening that lasts leaves a way out. Nothing ends it here: a late answer still opens. */
  function awaitOpen(late: MessageKey = 'terminal.noAnswer') {
    wait(OPEN_TIMEOUT_MS, () => {
      if (mapped || ended || disposed) return;
      admit();
      setText(status, late);
      mend();
      setText(reopen, 'terminal.retry');
      reopen.hidden = false;
      refresh();
    });
  }

  function address() {
    return opened && { ch, sid, generation: opened.generation, incarnation: opened.incarnation };
  }

  // The conn.state hint is display-only, but M8 uses it to cut write controls immediately:
  // controlGrant false or an elapsed grant expiry disables typing without waiting for a click.
  function grantHintOff(): boolean {
    const hint = options.getConnState?.();
    if (!hint) return false;
    if (hint.controlGrant === false) return true;
    return hint.grantExpiresAtMs !== undefined && Date.now() >= hint.grantExpiresAtMs;
  }

  function inControl() {
    return !onHold && epoch !== undefined && !waiting && !syncing && !uncertain && !ended && !disposed && !writeFenced && !grantHintOff();
  }

  /** Some output was lost: the workstation sends its whole screen again, and this page draws it. */
  const repairing = () => (mapped && behind > 0) || !!recovery || applying;
  const canType = () => mapped && !repairing() && inControl();
  /** Control is there, also while the site checks the last keys, and the keys open by themselves once the terminal has caught up. */
  const catchingUp = () => mapped && repairing() && (syncing || inControl());
  /** The output of now is not there yet, whoever has control. */
  const late = () => opening.going || repairing();

  /**
   * What answers this screen arrives, and the person sees where: its keys, a paste, its field, and what the terminal says
   * by itself to its program. While an opening goes on it could answer a question that nobody has seen, or one of another
   * hour, also when its lines are on screen. The conversation has its own screen: it needs control alone, as a stop does.
   */
  const keysOpen = () => canType() && !opening.going;
  /** A program that never stops writing can lose its output again and again: a Ctrl-C alone still goes to it, once it has a number. */
  const canInterrupt = () => keysOpen() || (catchingUp() && !syncing);
  /** The stop of a session does not go through its terminal. */
  const canStop = () => (mapped || repairing()) && inControl();

  function snapshot(): TerminalState {
    const live = mapped && !onHold && !disposed && !ended;
    return Object.freeze({
      mapped: live, ended: ended || disposed || revoked, refused: refused !== undefined, view: live && !revoked ? viewRef : undefined,
      epoch: live ? epoch : undefined, writable: canType(), status: status.textContent ?? '',
      canAcquire: live && !take.disabled, canRelease: live && !release.disabled, take: takeName(), unsure: uncertain, catchingUp: catchingUp(), send: sendState(),
      lines: opened, resting: RESTING.some((message) => shows(status, message)),
    });
  }

  /** A request for control goes on: it waits for the site, for the workstation or for the passkey of the person. */
  function acquiring() {
    return mapped && !onHold && (waiting || stepUpRequest !== undefined || (epoch !== undefined && !uncertain) ||
      (stepUpPrompt.isVisible() && challenge?.startTicket !== undefined));
  }

  function sendState(): SendState {
    if (ended || disposed) return 'over';
    if (submission.active) return 'sending';
    if (wish && !detached) return 'asking';
    if (canType() || catchingUp()) return 'send';
    return !uncertain && !revoked && (!take.disabled || acquiring()) ? 'take' : 'off';
  }

  /**
   * Runs now, or as soon as control is there. A refusal, a cut or a change of mind drops it, and so does a repair: at its
   * end the screen says something else, that nobody has seen yet.
   */
  function withControl(run: () => void, dropped: () => void) {
    // Each gesture has its own words.
    answering = false;
    if (canType()) { run(); return; }
    const free = snapshot().canAcquire;
    if (uncertain || catchingUp() || (!free && !acquiring())) { dropped(); return; }
    const before = wish;
    wish = { run, dropped };
    delivery.textContent = '';
    // Another gesture takes the place of the one that waited, and what it waited for does not leave.
    if (before && before.dropped !== dropped) before.dropped();
    if (free) acquire();
    else refresh();
  }

  function settleWish() {
    const ready = canType();
    if (!wish || (!ready && acquiring() && !catchingUp())) return;
    const { run, dropped } = wish;
    wish = undefined;
    if (ready) run();
    else dropped();
  }

  /** Until a key can arrive, who came to answer reads next to the keys what closes them, and which button opens them. */
  function advise(enabled: boolean) {
    // The bar on top speaks alone of what it holds by itself: the passkey step, a terminal that does not open, a lock.
    const quiet = enabled || acquiring() || refused !== undefined || ended || revoked || !reopen.hidden;
    if (answering && !quiet) {
      setText(delivery, take.disabled ? 'terminal.keys.wait' : uncertain ? 'terminal.keys.check' : 'terminal.keys.take', { button: take.textContent! });
    } else if (CLOSED.some((message) => shows(delivery, message))) delivery.textContent = '';
    // Their keyboard goes to the program as soon as it can, unless they went elsewhere.
    if (answering && enabled && doc.activeElement === host) focusScreen();
    answering &&= !enabled;
  }

  /**
   * What closes the keys during a repair ends with what the workstation sends, and with nothing else. It can keep that for
   * itself as long as its program writes: after this long without a step forward the page says so, and leaves a way out. A
   * site that holds says enough by itself.
   */
  function limitRepair(forward = false) {
    const lasts = repairing() && !onHold && !paused() && !ended && !disposed;
    if (lasts && (stuck || (limit && !forward))) return;
    clearTimeout(limit);
    limit = undefined;
    if (lasts) {
      limit = setTimeout(() => {
        limit = undefined;
        stuck = true;
        setText(reopen, 'terminal.retry');
        reopen.hidden = false;
        if (!waiting) say(standing());
        refresh();
      }, OPEN_TIMEOUT_MS);
      (limit as unknown as { unref?: () => void }).unref?.();
    } else if (stuck) {
      settleOpen();
      if (shows(status, 'terminal.behind')) setText(status, standing());
    }
  }

  function refresh() {
    settleWish();
    limitRepair();
    if (mapped && epoch !== undefined && !waiting && !onHold && HELD.some((message) => shows(status, message))) setText(status, standing());
    // With a doubt, control can be there with its typing closed: one gesture opens it again.
    const held = epoch !== undefined && !uncertain;
    // A click that starts a flow keeps the button disabled until the flow releases the popup.
    take.disabled = !!recovery || applying || !mapped || onHold || paused() || held || waiting || syncing || ended || (!!stepUpRequest && !detached);
    setText(take, takeName());
    release.disabled = epoch === undefined || waiting || ended || onHold;
    const shut = refused !== undefined || ended;
    if (options.toolbar) { take.hidden = held || shut; release.hidden = epoch === undefined || shut; }
    // Out of a session that opens no more, one name and one place for the way back.
    setText(close, shut ? 'refused.toList' : 'terminal.close');
    close.classList.toggle('st-button--primary', shut && reopen.hidden);
    close.classList.toggle('st-button--ghost', !shut || !reopen.hidden);
    close.classList.toggle('remote-way', shut);
    take.classList.toggle('remote-way', uncertain);
    screen.hidden = shut && !painted;
    if (opening.offer(mapped && !onHold, painted)) focusScreen();
    stop.disabled = !stopIfIncarnation || !canStop() || !!stopRequest;
    const enabled = keysOpen();
    const visible = !host.closest('[hidden], [inert]');
    surface.setInputEnabled(enabled && visible);
    promptBar.show(sendState(), enabled, opening.going || catchingUp(), canInterrupt());
    if (!late() && shows(delivery, 'chat.late')) delivery.textContent = '';
    advise(enabled);
    if (!canType()) dropPaste();
    if (!canStop()) stopPrompt.hide();
    for (const listener of listeners) listener(snapshot());
  }

  let shown = false;
  // Output came while the person was reading above it.
  let news = false;
  /** Above the last line, the way back to it, and whether something came there. */
  function offerEnd(came = false) {
    const above = surface.atEnd === false;
    if (above) elsewhere();
    news = above && (news || came);
    end.hidden = !above;
    end.classList.toggle('st-button--primary', news);
    end.classList.toggle('st-button--secondary', !news);
    setText(endName, news ? 'terminal.newOutput' : 'terminal.toEnd');
  }

  function clearStepUpError() {
    delete status.dataset.stepUpError;
  }

  function cancelStepUp() {
    const activeStepUp = stepUpRequest;
    stepUpRequest = undefined;
    ceremony = undefined;
    detached = false;
    activeStepUp?.abort();
    stepUpPrompt.hide();
  }

  // A challenge dies with the connection that asked for it: say so, until a new gesture.
  function dropConnectionCeremony() {
    const interrupted = stepUpRequest !== undefined || challenge !== undefined ||
      status.dataset.stepUpError === 'connection-lost';
    challenge = undefined;
    cancelStepUp();
    clearStepUpError();
    if (!interrupted) return;
    status.dataset.stepUpError = 'connection-lost';
    setText(status, 'stepUp.connection-lost');
    stepUpPrompt.setBusy(true);
    stepUpPrompt.show('stepUp.connection-lost');
  }

  // r4 §2.4 step 3 retry: the held `acquireChallengeId` is sent on every retry — the frozen
  // consumption wire — so the broker treats it as the reservation/consumption attempt for the
  // held challenge, never as a fresh initiation. A retry never initiates: without a held
  // challenge there is nothing to retry. The initial acquire stays bare.
  function retryAcquire() {
    const target = address();
    if (!target || !mapped || onHold || epoch !== undefined || ended || disposed) return;
    // r4 §2.4: one in-flight retry per pending challenge — a timer or wake tick while a
    // retry is still unanswered sends nothing; the broker reply re-arms the chain.
    if (waiting) return;
    const held = challenge?.acquireChallengeId;
    if (!held) return;
    waiting = true;
    if (!detached) setText(status, 'stepUp.pending');
    refresh();
    send({ ...target, t: 'term.ctl', action: 'acquire', acquireChallengeId: held });
  }

  // Opens the blank popup synchronously inside the caller's click, before any await.
  function startCeremony(): StepUpCeremony | undefined {
    if (!stepUp) return undefined;
    const request = new AbortController();
    stepUpRequest = request;
    const active = stepUp.openCeremony(request.signal, {
      onRetry: retryAcquire,
      onDetached() {
        if (stepUpRequest !== request || epoch !== undefined) return;
        detached = true;
        setText(status, 'stepUp.detached');
        refresh();
      },
    });
    ceremony = active;
    void active.done().then((outcome) => onCeremonyDone(request, active, outcome));
    return active;
  }

  function onCeremonyDone(request: AbortController, finished: StepUpCeremony, outcome: StepUpFlowOutcome) {
    if (stepUpRequest === request) stepUpRequest = undefined;
    if (disposed || ended || request.signal.aborted) return;
    if (outcome.status === 'completed') {
      // The wake-up already re-sent the acquire via onRetry; nothing else to do here.
      stepUpPrompt.hide();
      refresh();
      return;
    }
    if (outcome.status === 'cancelled') {
      challenge = undefined;
      stepUpPrompt.hide();
      if (!ended && epoch === undefined) setText(status, watching());
      refresh();
      return;
    }
    // failed / timeout / popup-closed: a fresh « Take control » mints a new ticket, and
    // the fallback gesture can re-hand the held one — but only when it was never posted.
    // A handed-off ticket may already be spent by the popup's POST, an expired ticket or
    // challenge is dead by definition: drop the held challenge so « Continuer la
    // vérification » stays disabled until a fresh acquire mints a new ticket.
    if (finished.handedOff || outcome.status === 'timeout' ||
      (outcome.status === 'failed' && outcome.reason === 'ticket-expired')) {
      // The dropped challenge can never be answered late (spent or expired by definition),
      // so stop waiting for it: only a fresh gesture starts a new ceremony afterwards.
      challenge = undefined;
      waiting = false;
    }
    const message = stepUpOutcomeMessage(outcome);
    status.dataset.stepUpError = outcome.status === 'failed' ? outcome.reason : outcome.status;
    setText(status, message);
    stepUpPrompt.show(message);
    stepUpPrompt.setBusy(!challenge?.startTicket);
    refresh();
  }

  function dropPaste() {
    paste = undefined;
    pastePrompt.hide();
  }

  /** One record of input: its number, or nothing when it did not leave. */
  function record(bytes: Uint8Array, origin: 'user' | 'terminal-reply'): number | undefined {
    const target = address();
    if (!target || !mapped || !inControl() || epoch === undefined || !bytes.length || bytes.length > maxInput) return undefined;
    // Never keep the bytes of submitted input for a retry. These counters only bound in-flight input.
    if (pending.size >= inputRecords || pendingBytes + bytes.length > inputBytes) {
      if (origin === 'user') setText(delivery, 'terminal.inputFull');
      return undefined;
    }
    if (origin === 'terminal-reply' && pending.size) return undefined;
    const next = inSeq + 1;
    if (!send({ ...target, t: 'term.in', epoch, inSeq: next, ackThrough, origin, dataB64: encode(bytes) }) || disposed) return undefined;
    inSeq = next;
    const last = opened && ordinal(opened.latestSeq) ? opened.latestSeq : 0;
    pending.set(next, {
      size: bytes.length, lines: opened, needs: (afterSeq ?? 0) < last ? last : Infinity,
      missed: origin !== 'user' ? undefined : isInterrupt(bytes) ? 'terminal.interruptRefused' : 'terminal.inputMissed',
    });
    pendingBytes += bytes.length;
    // Who writes reads the answer.
    if (origin === 'user') {
      surface.toEnd?.();
      followed = Date.now() + FOLLOW_MS;
    }
    return next;
  }

  // The questions that the screen showed at the tap. Another one is not for this text, nor for its return.
  let known: readonly string[] | undefined;
  const questions = () => options.questions?.();
  const asked = () => known !== undefined && questions()?.all.some((question) => !known!.includes(question)) === true;

  // What the steps on their way need: `keysOpen`, or `canType` for the conversation and for a stop.
  let way = keysOpen;
  const submission = createSubmission((bytes) => asked() || !way() ? undefined : record(bytes, 'user'), refresh);
  // Nothing gets between a text and its return.
  function sendInput(bytes: Uint8Array, origin: 'user' | 'terminal-reply'): boolean {
    const open = origin === 'user' && isInterrupt(bytes) ? canInterrupt : keysOpen;
    return open() && !submission.active && !host.closest('[hidden], [inert]') && record(bytes, origin) !== undefined;
  }

  function key(data: string) {
    const left = sendInput(encoder.encode(data), 'user');
    if (left) {
      if (/[\r\x03]/.test(data) && MISSED.some((message) => shows(delivery, message))) delivery.textContent = '';
      options.acted?.(ANSWER.test(data));
    } else if (data === '\x03' && submission.active) setText(delivery, 'terminal.interruptBehind');
    return left;
  }
  // Until then the end of what a person wrote at once comes in sight, however long its line is. A finger that moves the lines ends it.
  let followed = 0;
  let rest: ReturnType<typeof setTimeout> | undefined;
  function follow() {
    const left = followed - Date.now();
    if (left <= 0) return;
    clearTimeout(rest);
    rest = setTimeout(() => { if (followed) surface.toColumn?.(); }, Math.min(REST_MS, left));
  }
  const elsewhere = () => {
    followed = 0;
    options.acted?.(false);
  };
  // A finger that scrolls is taken away from the page.
  for (const sign of ['wheel', 'pointercancel']) view.addEventListener(sign, elsewhere, { capture: true, passive: true });
  /** Sends a text and its return, as long as it is `open`. `done` says once what became of it. False: it did not even start. */
  function submit(text: string, done: (outcome: Outcome) => void, open = keysOpen): boolean {
    if (!text || !open() || submission.active) return false;
    // Several lines are one paste for a program that can tell it, and nothing in them submits before the return.
    const parts = records(/[\t\n]/.test(text) && surface.pasteMode ? `\x1b[200~${text}\x1b[201~` : text, maxInput);
    const bytes = parts.reduce((sum, { length }) => sum + length, 0);
    const trouble = ACTING.test(text) ? 'terminal.send.blocked' : bytes >= inputBytes ? 'terminal.tooLong'
      : pendingBytes + bytes > inputBytes ? 'terminal.inputFull' : undefined;
    if (trouble) { setText(delivery, trouble); return false; }
    delivery.textContent = '';
    known = questions()?.shown;
    way = open;
    submission.start([parts, [RETURN]], (outcome) => {
      // What is left of it in the program would join the next text.
      if (outcome === 'uncertain') uncertain = true;
      if (outcome !== 'sent') setText(delivery, `terminal.send.${outcome}`);
      done(outcome);
    });
    refresh();
    return true;
  }
  /** Stops the answer of the program. What was asked stays asked. */
  function interrupt(done: (outcome: Outcome) => void): boolean {
    if (!canType() || submission.active) return false;
    // A question that comes meanwhile stops with the answer.
    known = undefined;
    way = canType;
    submission.start(STOP, done);
    refresh();
    return true;
  }
  function stagePaste(data: string) {
    if (host.closest('[hidden], [inert]') || !keysOpen() || !data) return;
    elsewhere();
    dropPaste();
    stopPrompt.hide();
    const bytes = encoder.encode(data);
    if (bytes.length > maxInput || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(data)) {
      setText(delivery, 'terminal.pasteBlocked');
      return;
    }
    paste = bytes;
    pastePrompt.show('terminal.pasteExplain', { bytes: bytes.length });
  }

  const take = action(options.toolbar ?? controls, 'control.take',
    () => options.sessionAction ? options.sessionAction('take') : acquire(), 'primary');
  function acquire() {
    if (!opened || !snapshot().canAcquire) return;
    if (epoch !== undefined) { trust(); return; }
    cancelStepUp();
    clearStepUpError();
    challenge = undefined;
    waiting = true;
    setText(status, 'control.requesting');
    // r3: the blank popup opens synchronously inside this gesture, before any await and
    // before the acquire leaves the tab — the ticket arrives afterwards on the live socket.
    // A stale hint that says the grant is held is the only reason not to open it.
    if (stepUp && options.getConnState?.()?.controlGrant !== true) startCeremony();
    refresh();
    if (settling === undefined) ask();
  }
  function settled(previous: number) {
    if (settling !== previous) return;
    settling = undefined;
    ask();
  }
  function ask() {
    const target = address();
    if (target && waiting && epoch === undefined) send({ ...target, t: 'term.ctl', action: 'acquire' });
  }
  /** The person has looked at the terminal, and control is still there: typing opens again. Nothing is sent again. */
  function trust() {
    uncertain = false;
    delivery.textContent = '';
    setText(status, standing());
    refresh();
    focusInput();
  }
  function focusInput() {
    if (options.focusChat?.() || !isTerminalPaneVisible()) return;
    if (opening.going) focusScreen(); else surface.focus();
  }
  /** The keys go to the program if one would arrive there, and to the lines on screen otherwise. A blank screen takes no focus. */
  function focusScreen() {
    if (keysOpen() && isTerminalPaneVisible()) surface.focus();
    else (painted ? host : heading).focus({ preventScroll: true });
  }
  function goToEnd() {
    surface.toEnd?.();
    focusScreen();
  }
  const release = action(options.toolbar ?? controls, 'control.release',
    () => options.sessionAction ? options.sessionAction('release') : releaseControl(true));
  function releaseControl(byHand = false) {
    const target = address();
    if (!target || epoch === undefined || waiting) return;
    waiting = true;
    leaving = byHand;
    if (byHand) elsewhere();
    note('control.releasing');
    refresh();
    send({ ...target, t: 'term.ctl', action: 'release', epoch });
  }

  const stop = action(controls, 'terminal.stop', () => {
    if (stop.disabled) return;
    elsewhere();
    dropPaste();
    stopPrompt.show('terminal.stopExplain');
  });
  function isTerminalPaneVisible(): boolean {
    if (!host.isConnected || host.hidden || host.closest('[hidden]')) return false;
    const win = doc.defaultView;
    if (!win) return true;
    if (typeof win.matchMedia === 'function' && !win.matchMedia('(min-width: 48rem)').matches) {
      return false;
    }
    return win.getComputedStyle(host).display !== 'none';
  }

  const unsent = () => setText(delivery, 'terminal.send.refused');
  const promptBar = mountPromptBar(view, {
    draft: options.draft,
    edited: elsewhere,
    withControl(run) {
      elsewhere();
      known = questions()?.shown;
      const waits = !canType();
      const lines = opened;
      withControl(() => {
        // The terminal opened again while this text waited for control: it was for the lines of before.
        if (opened !== lines) { unsent(); return; }
        const now = questions();
        // Who has control looks at the terminal: a cut of the conversation takes nothing from its keys.
        const unread = now?.coming || (waits && now?.cut);
        if (!asked() && !unread) { run(); return; }
        setText(delivery, asked() ? 'terminal.send.asked' : 'terminal.send.unread');
        // These words push the field down. Who comes back from the passkey sees both, under the question.
        doc.defaultView!.requestAnimationFrame(() => promptBar.reveal());
      }, unsent);
    },
    closed() { if (late()) setText(delivery, ['chat.late', 'terminal.send.refused']); else unsent(); },
    submit, sendKey: key, focusTerminal: () => { if (isTerminalPaneVisible()) surface.focus(); },
  });

  const pastePrompt = confirmation(view, 'terminal.pasteSend', 'terminal.pasteCancel', () => {
    const bytes = paste;
    paste = undefined;
    if (bytes) sendInput(bytes, 'user');
    surface.focus();
  }, () => { paste = undefined; surface.focus(); });
  const stopPrompt = confirmation(view, 'terminal.stopConfirm', 'terminal.stopCancel', () => { void confirmStop(); });
  const stepUpPrompt = createStepUpPrompt(
    options.toolbar ?? view,
    () => { void confirmStepUp(); },
    () => {
      cancelStepUp();
      clearStepUpError();
      challenge = undefined;
      if (!ended && epoch === undefined) setText(status, watching());
      refresh();
      take.focus();
    },
  );

  function stepUpOutcomeMessage(
    outcome: Exclude<StepUpFlowOutcome, { readonly status: 'completed' | 'cancelled' }>,
  ): MessageKey {
    switch (outcome.status) {
      case 'popup-closed': return 'stepUp.popupClosed';
      case 'timeout': return 'stepUp.timeout';
      case 'failed':
        switch (outcome.reason) {
          case 'popup-blocked': return 'stepUp.popupBlocked';
          case 'handoff-failed': return 'stepUp.handoffFailed';
          case 'ticket-expired': return 'stepUp.ticketExpired';
          case 'channel-error': return 'stepUp.channelError';
          case 'unavailable': return 'stepUp.unavailable';
          case 'missing-challenge': return 'stepUp.noChallenge';
        }
    }
  }

  // True while a ceremony of ours has already handed its ticket to an open popup.
  function ceremonyStarted(): boolean {
    return stepUpRequest !== undefined && ceremony !== undefined && ceremony.started;
  }

  function handleStepUpRefusal(code: StepUpErrorCode) {
    status.dataset.stepUpError = code;
    setText(status, `stepUp.${code}`);
    if (code === 'step-up-required' || code === 'step-up-expired') {
      if (ceremonyStarted()) {
        // The popup already holds this connection's ticket; nothing to offer again.
        stepUpPrompt.hide();
      } else {
        // No ticket is on any popup: drop the blank ceremony and offer the second gesture
        // (« Continuer la vérification »). Disabled until a fresh acquire mints a ticket.
        cancelStepUp();
        stepUpPrompt.show(`stepUp.${code}`);
        stepUpPrompt.setBusy(!challenge?.startTicket);
      }
    } else {
      if (!ceremonyStarted()) cancelStepUp();
      stepUpPrompt.hide();
    }
    refresh();
  }

  // The second explicit gesture: opens the blank popup synchronously inside this click and
  // hands it the held ticket. Never called without a live challenge.
  function confirmStepUp() {
    if (disposed || ended || !mapped || epoch !== undefined || waiting) return;
    const current = challenge;
    if (!stepUp) {
      status.dataset.stepUpError = 'unavailable';
      setText(status, 'stepUp.unavailable');
      stepUpPrompt.setError('stepUp.unavailable');
      return;
    }
    if (!current?.startTicket) {
      status.dataset.stepUpError = 'no-challenge';
      setText(status, 'stepUp.noChallenge');
      stepUpPrompt.setError('stepUp.noChallenge');
      return;
    }
    cancelStepUp();
    clearStepUpError();
    setText(status, 'stepUp.inProgress');
    stepUpPrompt.setBusy(true);
    const active = startCeremony();
    refresh();
    if (active?.popup) active.start(current.startTicket, current.ticketExpiresAtMs, current.expiresAtMs);
  }

  async function confirmStop() {
    const target = address();
    if (!target || !stopIfIncarnation || stop.disabled) return;
    const request = new AbortController();
    stopRequest = request;
    refresh();
    try {
      const result = await stopIfIncarnation({ ...target, nodeId }, request.signal);
      if (request.signal.aborted) return;
      setText(delivery, ({ stopped: 'terminal.stopped', stale: 'terminal.stopStale', refused: 'terminal.stopRefused' } as const)[result]);
    } catch {
      if (!request.signal.aborted) setText(delivery, 'terminal.stopFailed');
    } finally {
      if (stopRequest === request) stopRequest = undefined;
      if (!disposed) refresh();
    }
  }

  const surface = options.terminal(host, { key, paste: stagePaste, scrolled: () => offerEnd() });
  refresh();

  function clearPending() {
    if (pending.size) markUncertain();
    pending.clear();
    pendingBytes = 0;
    submission.lose();
  }

  function markUncertain() {
    uncertain = true;
    // r4: the outcome stays unknown — check the terminal; mutations are never resent automatically.
    setText(delivery, 'terminal.inputUncertain');
  }

  function control(frame: Extract<BrowserFrame, { t: 'term.ctl.state' }>) {
    if (!opened || frame.sid !== sid || frame.incarnation !== opened.incarnation || frame.generation !== opened.generation) return;
    if (frame.state === 'granted') {
      if (!waiting || epoch !== undefined) return;
      clearPending();
      uncertain = false;
      lost = undefined;
      keptUntil = 0;
      delivery.textContent = '';
      inSeq = ackThrough = 0;
      epoch = frame.epoch;
      // Who types sees where, even in a program that has written nothing yet.
      if (!opening.going) uncover(true);
      // A fresh acquire-execute granted a new epoch: the M8 write fence lifts with it.
      writeFenced = false;
      challenge = undefined;
      // The grant may have arrived on a stale hint: the popup opened by the click is not needed.
      cancelStepUp();
      clearStepUpError();
      armGrantExpiry();
    } else if (frame.epoch !== undefined) {
      if (frame.syncEnded) settled(frame.epoch);
      if (epoch !== frame.epoch) return;
      clearPending();
      epoch = undefined;
      syncing = false;
      lost = leaving ? undefined : frame.state === 'lost-link' ? 'control.released' : `control.${frame.state}`;
      if (frame.state !== 'released') keptUntil = 0;
      if (leaving) uncertain = leaving = false;
      stopRequest?.abort();
    } else if (frame.state === stepUpPendingState) {
      // r4 (M2): non-terminal, but only when the frame names the held challenge and is
      // unexpired. The same challenge and ceremony are preserved — no popup is reopened, no
      // ticket is re-handed, nothing is consumed or discarded. A pending for an unknown or
      // expired challenge fails closed while a challenge is held: it is dropped and only an
      // explicit fresh gesture starts a new ceremony. Otherwise (nothing outstanding, or no
      // held challenge at all) the frame is ignored.
      // The pending state is wire-only (`stepUpPendingState`): the runtime frame is a
      // `StepUpPendingFrame`; readStepUpPending re-validates its fields from the wire.
      const pending = readStepUpPending(frame as unknown as StepUpPendingFrame);
      const held = challenge?.acquireChallengeId;
      const namesHeld = pending !== null && held !== undefined && pending.acquireChallengeId === held;
      const live = pending !== null && pending.expiresAtMs > Date.now();
      if (!namesHeld || !live) {
        // Fail closed whenever this connection is waiting for a proof or holds a
        // challenge this frame contradicts — including an unnamed or unparseable
        // pending with nothing held (MINOR-3: no more stuck "Requesting control…").
        // Only an explicit fresh gesture starts a new ceremony afterwards.
        if (waiting || held !== undefined) {
          cancelStepUp();
          challenge = undefined;
          waiting = false;
          const message = pending !== null && namesHeld
            ? 'stepUp.acquire-challenge-expired'
            : 'stepUp.noChallenge';
          status.dataset.stepUpError = pending !== null && namesHeld ? 'acquire-challenge-expired' : 'no-challenge';
          setText(status, message);
          stepUpPrompt.show(message);
          stepUpPrompt.setBusy(true);
          refresh();
        }
        return;
      }
      if (!waiting || epoch !== undefined) return;
      waiting = false;
      clearStepUpError();
      if (!detached) setText(status, 'stepUp.pending');
      refresh();
      ceremony?.pending();
      return;
    } else if (!waiting || epoch !== undefined) {
      return;
    } else {
      const stepUpCode = classifyStepUpRefusal(frame);
      if (stepUpCode) {
        waiting = false;
        const issued = frame.state === 'refused-step-up-required' ? readStepUpChallenge(frame) : null;
        if (issued) {
          challenge = issued;
          if (ceremony && ceremony.popup && !ceremony.started) {
            // The popup opened synchronously on the take-control click; the ticket arrives now:
            // hand it over once. A polling refusal while it is already started must not re-hand it.
            ceremony.start(issued.startTicket, issued.ticketExpiresAtMs, issued.expiresAtMs);
          }
        } else {
          // A refusal that mints no ticket consumes the held challenge and settles the
          // ceremony (terminal refusal): only a fresh explicit gesture starts a new one.
          challenge = undefined;
          cancelStepUp();
        }
        handleStepUpRefusal(stepUpCode);
        return;
      }
      // This answer is final: no ticket will come, so the passkey step and its window close now.
      challenge = undefined;
      clearStepUpError();
      cancelStepUp();
    }
    waiting = false;
    const refused = frame.state !== 'granted' && frame.epoch === undefined;
    note(!refused ? standing() : frame.state === 'refused-step-up-required' ? 'stepUp.step-up-required' :
      frame.state === 'refused-held' && Date.now() < keptUntil ? 'control.refused-kept' : `control.${frame.state}`);
    // Who took control by sending stays in the field.
    const stays = wish !== undefined;
    refresh();
    if (frame.state === 'granted' && !stays) focusInput();
  }

  function finish(message: MessageKey) {
    ended = true;
    refused = undefined;
    // Nothing more of an opening comes: what came is all that there is to see.
    if (opening.stop()) uncover(true);
    settleOpen();
    endHold();
    mend();
    cancelGrantExpiry();
    clearPending();
    challenge = undefined;
    cancelStepUp();
    setText(status, message);
    stopRequest?.abort();
    refresh();
  }

  /** The owner stopped everything: this terminal is over, and nothing opens it again by itself. */
  function stopped() {
    // Asked for before this page heard of the stop, it could still open.
    if (!mustRequest) leaveOpen();
    empty();
    if (options.reopen) after = 'terminal.closedByStop';
    finish('terminal.closedByStop');
    offerAgain();
  }

  /**
   * The cause of its end passes: the sentence that told it gives way to the button that opens the session again, while the
   * site serves. After a stop its workstation has to be back first: until then the list is the way back.
   */
  function offerAgain(linked = true) {
    if (!after) return;
    const hint = linked ? options.getConnState?.() : undefined;
    const offered = hint !== undefined && serves(hint) && !(after === 'terminal.closedByStop' && options.away?.());
    if (offered === !reopen.hidden) return;
    if (offered) {
      setText(status, after);
      setText(reopen, 'terminal.reopen');
      reopen.hidden = false;
    } else settleOpen();
    refresh();
  }

  function cancelGrantExpiry() {
    grantExpiryCancel?.();
    grantExpiryCancel = undefined;
  }

  function armGrantExpiry() {
    cancelGrantExpiry();
    // Only a live grant epoch with a future lease expiry needs a timer: at expiry the
    // lease lapses even with no fresh `conn.state` frame, so fence with the revoked
    // copy instead of leaving a stale in-control display until the next keystroke.
    const expiresAtMs = options.getConnState?.()?.grantExpiresAtMs;
    if (epoch === undefined || expiresAtMs === undefined || expiresAtMs <= Date.now()) return;
    const timer = setTimeout(() => {
      grantExpiryCancel = undefined;
      if (disposed || ended || epoch === undefined) return;
      withdraw();
    }, Math.min(expiresAtMs - Date.now(), 2_147_483_647));
    (timer as unknown as { unref?: () => void }).unref?.();
    grantExpiryCancel = () => clearTimeout(timer);
  }

  // r4 (M8): the shared core of every authorization invalidation on this connection. Queued
  // mutations are cancelled (never resent automatically), the lease epoch is dropped and
  // write controls stay disabled until a fresh acquire grants a new epoch.
  function fenceWrites(reason: MessageKey) {
    if (epoch !== undefined) lost = reason;
    cancelGrantExpiry();
    waiting = false;
    clearPending();
    syncing = false;
    epoch = undefined;
    writeFenced = true;
    challenge = undefined;
    cancelStepUp();
    clearStepUpError();
  }

  /** The site withdrew control. It is said where it can be taken again: `standing` says it when the terminal is back. */
  function withdraw() {
    fenceWrites('control.revoked');
    if (mapped) note(paused() ? 'terminal.resuming' : 'control.revoked');
    refresh();
  }

  // The link of the workstation dropped, not the one of this page. The site keeps the terminal
  // and opens it again by itself; until its list confirms the session, nothing can be typed.
  function hold() {
    if (ended) offerAgain();
    if (disposed || ended) return;
    refused = undefined;
    tries = 0;
    settleOpen();
    submission.lose();
    if (recovery || applying) {
      if (!leaveOpen()) return;
      dropHalf();
    }
    resuming = !!opened;
    mapped = waiting = syncing = false;
    if (!onHold) startHold(!!opened && !listed);
    refresh();
  }

  /** `resumes`: the site has just started, and has named no workstation yet. Its link with this one is not known to be lost. */
  function startHold(resumes: boolean) {
    onHold = true;
    if (!resumes) { absent(); return; }
    if (!revoked) { say('terminal.resuming'); count(); }
    const timer = setTimeout(() => { cancelAway = undefined; absent(); refresh(); }, AWAY_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    cancelAway = () => clearTimeout(timer);
  }

  /**
   * The workstation is gone: the status says what the page says of it, and gives it back. A terminal that a stop closed waits
   * for it too. One that resumes still can, until the page itself has waited for too long.
   */
  function absent(): Absence | undefined {
    const missing = options.absence?.();
    if (after === 'terminal.closedByStop' && shows(status, after)) {
      setText(status, missing ? [after, missing] : after);
      return missing;
    }
    if (!onHold || (cancelAway && missing !== 'workstation.late') || revoked || ended) return undefined;
    cancelAway?.();
    cancelAway = undefined;
    mend();
    const said = missing ?? 'workstation.gone';
    say(said);
    return said;
  }

  // The list of the workstation is back and still holds this session.
  function back() {
    if (ended) offerAgain();
    if (disposed || ended) return;
    const first = !listed;
    listed = true;
    if (!onHold) {
      // A site that just started never says that the workstation was away: its first list alone tells that it came.
      if (first) askAgain();
      return;
    }
    endHold();
    if (mustRequest) { request(); return; }
    if (mapped) { mend(); say(standing()); } else {
      say(opened ? 'terminal.resuming' : 'terminal.opening');
      awaitOpen();
    }
    refresh();
  }

  function say(message: MessageKey) {
    if (!stepUpRequest && !stepUpPrompt.isVisible()) setText(status, message);
  }

  return {
    localize() { localizeTexts(view); entitle(); refresh(); },
    /** The session has another name, or another language names it. */
    renamed: entitle,
    visibilityChanged() {
      const before = shown;
      shown = !host.closest('[hidden], [inert]');
      surface.setInputEnabled(keysOpen() && shown);
      // When a window opens in the same gesture, a browser can keep the new size of the terminal for itself. It says nothing
      // either of a terminal that leaves the screen before its first image.
      if (shown !== before) surface.settle?.();
    },
    snapshot,
    subscribe(listener: (state: TerminalState) => void) {
      listeners.add(listener);
      listener(snapshot());
      return () => { listeners.delete(listener); };
    },
    acquire,
    release() { if (snapshot().canRelease) releaseControl(true); },
    withControl,
    /** The program asks something: the person comes here to answer it with one key. The same tap asks for control, unless a doubt closes the keys. */
    answer() {
      goToEnd();
      // A question begins at the left, wherever the person was.
      host.scrollLeft = 0;
      const before = wish;
      if (before) {
        // Control is asked for already. A text or a stop that waits for it would answer in place of the person: it gives way.
        wish = { run: focusScreen, dropped() {} };
        before.dropped();
      } else withControl(focusScreen, () => {});
      answering = !keysOpen();
      refresh();
      // The bar on top and the words above the keys have their size by now: the place of the keys is known.
      promptBar.reveal();
    },
    /** A text of the conversation, which shows by itself what Claude asks: it does not wait for the lines of this terminal. */
    submit: (text: string, done: (outcome: Outcome) => void) => submit(text, done, canType),
    interrupt,
    /** Another way in may have reached the terminal: the person looks at it before anything else leaves. */
    doubt() {
      if (disposed || ended || uncertain) return;
      markUncertain();
      refresh();
    },
    start() {
      if (!options.away?.()) { request(); return; }
      // The site would only keep it waiting. Its list tells when the workstation is there.
      mustRequest = true;
      hold();
    },
    receive(frame: BrowserFrame) {
      if (frame.ch !== ch || disposed || ended) return;
      switch (frame.t) {
        case 'term.opened': {
          if (frame.sid !== sid || (opened && (frame.incarnation !== opened.incarnation ||
            frame.generation !== opened.generation))) return;
          // An open proves that the link of the workstation is live, even when a pause of the site hid its list.
          if (!options.away?.()) listed = true;
          admit();
          const firstOpen = !opened;
          const wasResuming = resuming;
          resuming = false;
          waitForListing = false;
          settleOpen();
          // A site that opens and refuses in turn is asked later each time: only an opening that lasts starts the count again.
          if (tries) wait(RETRY_DELAYS_MS.at(-1)!, () => { tries = 0; });
          if (!firstOpen && (mapped || wasResuming)) {
            syncing = epoch !== undefined;
            settling ??= epoch;
            if (syncing) note('terminal.inputChecking');
            if (epoch === undefined) waiting = false;
          }
          revoked = false;
          if (!onHold) mend();
          opened = frame;
          // The workstation is there again: it owes nothing more than the records up to this one.
          if (behind) behind = ordinal(frame.latestSeq) && (afterSeq ?? 0) < frame.latestSeq ? frame.latestSeq : 0;
          viewRef = typeof frame.chatViewRef === 'string' && /^[A-Za-z0-9_-]{32}$/.test(frame.chatViewRef)
            ? frame.chatViewRef : undefined;
          mapped = true;
          // What is on screen stays there: only an empty one waits for the output of now.
          if (!painted || opening.going) {
            const end = ordinal(frame.latestSeq) ? frame.latestSeq : undefined;
            opening.start(afterSeq ?? 0, end ?? 0);
            // Without its place the output of now cannot be told from the past: the lines show as they come.
            if (end === undefined) setText(outputStatus, 'terminal.outputUnmarked');
          }
          if (frame.gap || recovery) {
            recovery ??= { parts: [], length: 0 };
            if (!recovery.filled) setText(outputStatus, 'terminal.outputGap');
            // The loss goes up to the last record: nothing is left to come before the program writes again.
            if (recovery.through !== undefined && recovery.through >= frame.latestSeq) { recovery = undefined; uncover(true); }
          }
          // The program places its words by the columns and the rows of its own screen: another size mixes them up.
          const grid = gridOf(frame.size);
          sizeStatus.hidden = !!grid;
          if (grid) surface.hostSize?.(grid.cols, grid.rows);
          else setText(sizeStatus, 'terminal.sizeUnusable');
          if (epoch === undefined && !waiting && !stepUpRequest && !stepUpPrompt.isVisible()) {
            note(standing());
          }
          refresh();
          return;
        }
        case 'term.out': {
          if (!opened || !mapped || frame.sid !== sid || frame.incarnation !== opened.incarnation ||
              typeof frame.dataB64 !== 'string' || frame.dataB64.length > 4 * Math.ceil(recordBytes / 3)) return;
          let data: string;
          try { data = atob(frame.dataB64); } catch { return; }
          const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0));
          opening.goOn();
          // Its word does not come with the output that the program goes on writing.
          if (behind !== Infinity) limitRepair(true);
          if (recovery) {
            const pending = recovery;
            if (frame.seg !== pending.parts.length || pending.length + bytes.length > 4194304 ||
                (pending.through !== undefined && frame.firstSeq !== pending.through + 1) ||
                ((frame.seg || !frame.segLast) && frame.firstSeq !== frame.lastSeq) ||
                (!frame.segLast && bytes.length !== recordBytes)) {
              finish('terminal.interrupted');
              return;
            }
            pending.parts.push(bytes);
            pending.length += bytes.length;
            if (!frame.segLast) { credit.consumed(bytes.length); return; }
            const paint = new Uint8Array(pending.length);
            let offset = 0;
            for (const part of pending.parts) { paint.set(part, offset); offset += part.length; }
            recovery = undefined;
            applying = true;
            const window = credit;
            surface.write(paint, undefined, () => {
              if (disposed || ended || !mapped || recovery || credit !== window) return;
              if (afterSeq === null || afterSeq < frame.lastSeq) afterSeq = frame.lastSeq;
              applying = false;
              arrived(frame);
              refresh();
              window.consumed(bytes.length);
            });
            return;
          }
          if (frame.segLast) {
            afterSeq = frame.lastSeq;
            receivedSegBytes = 0;
          } else {
            if (afterSeq === null || afterSeq < frame.firstSeq - 1) afterSeq = frame.firstSeq - 1;
            receivedSegBytes += bytes.length;
          }
          const lease = epoch;
          const before = emptied;
          const reply = canType() && frame.firstSeq > opened.latestSeq ? (value: string) => {
            if (lease === epoch && before === emptied) sendInput(encoder.encode(value), 'terminal-reply');
          } : undefined;
          const window = credit;
          surface.write(bytes, reply, () => {
            if (!disposed && before === emptied) {
              arrived(frame);
              offerEnd(true);
              follow();
            }
            // A write finished after a cut belongs to the window of the old connection.
            if (!disposed && !ended && credit === window) window.consumed(bytes.length);
          });
          return;
        }
        case 'term.ctl.state':
          control(frame);
          return;
        case 'term.in.ack': {
          const left = pending.get(frame.inSeq);
          if (!left) return;
          pending.delete(frame.inSeq);
          pendingBytes -= left.size;
          if (frame.inSeq === ackThrough + 1) ackThrough = frame.inSeq;
          if (frame.result === 'uncertain') markUncertain();
          if (frame.result === 'refused') {
            // During a repair the workstation takes no key, and an older one no Ctrl-C either: this one alone is lost. Control
            // is still there, and what follows has the right number.
            const early = frame.reason === 'channel-not-ready';
            const said = early ? left.missed : 'terminal.inputRefused';
            if (said && !uncertain) setText(delivery, said);
            if (!early) releaseControl();
            // The terminal opened again since, or what it waited for is here: what this one says is over.
            else if (left.lines === opened && (afterSeq ?? 0) < left.needs) behind = Math.max(behind, left.needs);
          }
          submission.answered(frame.inSeq, frame.result);
          refresh();
          return;
        }
        case 'term.in.synced':
          if (frame.sid !== sid) return;
          settled(frame.epoch);
          if (frame.epoch !== epoch || !syncing) return;
          clearPending();
          if (frame.evicted) markUncertain();
          inSeq = ackThrough = frame.syncedThroughInSeq;
          syncing = false;
          note(standing());
          refresh();
          return;
        case 'term.gap':
          recovery = { parts: [], length: 0, through: frame.toSeq, filled: frame.filled };
          applying = false;
          behind = 0;
          mapped = false;
          afterSeq = frame.toSeq;
          receivedSegBytes = 0;
          cancelStepUp();
          if (epoch !== undefined) note('terminal.resuming');
          if (!frame.filled) setText(outputStatus, 'terminal.outputLost');
          else if (shows(outputStatus, 'terminal.outputGap') || shows(outputStatus, 'terminal.outputLost')) outputStatus.textContent = '';
          surface.reset();
          emptied++;
          refresh();
          return;
        case 'term.exit':
          if (frame.sid !== sid) return;
          if (frame.reason === 'opt-out' || frame.reason === 'not-opted-in') {
            options.forget?.();
            promptBar.clear();
          }
          if (frame.reason !== undefined) {
            empty();
            if (options.reopen && Object.hasOwn(PASSING, frame.reason)) after = PASSING[frame.reason];
          }
          // Only the record of the workstation names the life that ended: without it, the session can go on.
          finish(frame.reason === undefined ? 'incarnation' in frame ? 'terminal.ended' : 'refused.unknown' :
            Object.hasOwn(EXIT_MESSAGES, frame.reason) ? EXIT_MESSAGES[frame.reason] : 'refused.unknown');
          // Now that it is the way out, a phone shows it too.
          if (frame.reason !== undefined) close.focus();
          return;
        case 'err': {
          if (frame.code === 'killed') { stopped(); return; }
          if (frame.retryable && frame.resuming) {
            admit();
            settleOpen();
            fenceWrites('control.released');
            if (frame.code === 'broker-superseded') waitForListing = true;
            settling = undefined;
            mapped = false;
            resuming = !!opened;
            if (!opened && frame.code === 'capacity') {
              note('refused.capacity');
              setText(reopen, 'terminal.retry');
              reopen.hidden = false;
            } else {
              note(opened || paused() ? 'terminal.resuming' : 'terminal.opening');
              // The site opens it by itself, and says nothing when it cannot. The page does not ask for a second one.
              if (!onHold) awaitOpen('terminal.resuming');
            }
            refresh();
            return;
          }
          if (frame.code === 'not-available' && options.away?.()) {
            leaveChannel();
            hold();
            return;
          }
          const refusal = refusalOf(frame.code, frame.retryable);
          if (refusal.way === 'take' && mapped) loseControl(refusal.say); else refuse(refusal, frame.retryable);
        }
      }
    },
    // A stop ends this terminal. A quarantine closes it until it is lifted, with any pending ceremony and acquire challenge:
    // its lift never restores the previous grant. The site says it again every two seconds: only a try made meanwhile
    // changes something.
    restrict(lock: Lock) {
      if (disposed || ended) return;
      if (lock === 'killed') {
        // What only the list can open again keeps its own reason.
        if (refused?.way !== 'list') stopped();
        return;
      }
      const first = !revoked;
      if (first) {
        fenceWrites('control.revoked');
        revoked = true;
        listed = false;
        // Nothing of it stays, nor its place: what the site would go on with is not on screen any more.
        startOver();
        empty();
      }
      const refusal = refusalOf(lock, true);
      if (!refused || (refused.way === 'retry' && (first || refused.say !== refusal.say))) refuse(refusal);
    },
    /** The site serves, for the first time on this link or again: it has made sure of its place, or the quarantine is over. */
    served() {
      if (disposed || ended) return;
      const wakes = asleep;
      asleep = false;
      // Its workstation comes back after it: before the list names this session, the site could only refuse.
      if (refused?.way === 'retry' && options.away?.()) hold();
      else if (wakes && !onHold) request();
      else askAgain();
    },
    // r4 (M8): controlGrant became false or the state generation changed on this connection —
    // grants, ceremonies and leases are invalidated immediately at the UI too.
    grantRevoked() {
      if (disposed || ended) return;
      withdraw();
    },
    // A new conn.state hint arrived: re-evaluate the write controls (grant / lease expiry).
    hintUpdated() {
      offerAgain();
      if (disposed || ended) return;
      const hint = options.getConnState?.();
      // While it holds the site cuts its workstations too: what follows is still the same return.
      if (paused()) listed = false;
      if (revoked && hint && !hint.latches.quarantined) {
        revoked = false;
        // Lifted, and the site does not serve yet: all that is left to say is that it resumes.
        if (paused() && refused?.way === 'retry') refuse({ say: 'terminal.resuming', way: 'retry' }, true);
      }
      armGrantExpiry();
      if (mapped && !onHold && (paused() || shows(status, 'terminal.resuming'))) say(standing());
      refresh();
    },
    hold,
    back,
    absent,
    suspend() {
      offerAgain(false);
      if (disposed || ended) return;
      if (epoch !== undefined) keptUntil = Infinity;
      refused = undefined;
      tries = 0;
      listed = false;
      endHold();
      submission.lose();
      // The site forgets every channel of a link that is gone.
      mustRequest = true;
      mapped = false;
      waiting = false;
      syncing = false;
      if (recovery || applying) {
        dropHalf();
        empty();
        fenceWrites('control.released');
      }
      settleOpen();
      credit = receiveWindow(ch, () => false);
      dropConnectionCeremony();
      stopRequest?.abort();
      if (!stepUpRequest && !stepUpPrompt.isVisible()) {
        setText(status, 'terminal.resuming');
        count();
      }
      refresh();
    },
    /** The link is back, and what was asked on the former one is gone. `served` asks again: a stop is told by then. */
    resume() {
      if (disposed || ended) return;
      keptUntil = Math.min(keptUntil, Date.now() + KEPT_MS);
      mapped = waiting = syncing = false;
      asleep = mustRequest = true;
      dropConnectionCeremony();
      endHold();
      // Another server may not have the workstation yet. Only back() on a matching
      // catalogue row can request this cursor on the new connection.
      if (waitForListing) startHold(true);
      request();
    },
    disconnected() { finish('link.closed'); },
    dispose() {
      disposed = true;
      for (const listener of listeners) listener(snapshot());
      listeners.clear();
      settleOpen();
      endHold();
      mend();
      opening.stop();
      cancelGrantExpiry();
      challenge = undefined;
      dropPaste();
      stopPrompt.hide();
      cancelStepUp();
      stopRequest?.abort();
      submission.lose();
      promptBar.dispose();
      clearTimeout(limit);
      clearTimeout(rest);
      surface.dispose();
      view.remove();
    },
  };
}
