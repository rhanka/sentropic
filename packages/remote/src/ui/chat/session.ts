import { setText } from '../i18n/text.ts';
import type { Questions, openTerminal } from '../terminal/view.ts';
import { sessionAnswers } from './answers.ts';
import { commands } from './commands.ts';
import type { Abilities } from './contract.ts';
import { controls } from './controls.ts';
import type { Draft } from './drafts.ts';
import { conversationFeed } from './feed.ts';
import type { Message, Permission } from './model.ts';
import type { FeedState, Fields } from './reader.ts';
import { threadView } from './thread.ts';

/** A site that says nothing for this long about a new session has no conversation to show. */
const DISCOVERY_MS = 5000;
/** The list is made again every two seconds, and one failed check of Claude can pass. After this long, it is an answer. */
export const UNREADABLE_MS = 6000;

interface Options {
  readonly terminal: ReturnType<typeof openTerminal>;
  readonly sid: string;
  readonly fetcher: typeof fetch;
  /** What was written here and has not been sent. It outlives this conversation. */
  readonly draft: Draft;
  /** Who answers: « Claude ». Empty when unknown. */
  agent(): string;
  /** The list says that this session waits for the person. */
  waiting(): boolean;
  can?(): Abilities;
  /** Whether a conversation can be read here, and how many requests wait in it. */
  panes(available: boolean, requests: number): void;
}

/** The turn that goes on: its end has not been told, also while nothing comes. */
const current = (last?: Message) => last?.end === undefined ? last : undefined;
const waitingIn = (message?: Message) =>
  (message?.blocks ?? []).filter((block): block is Permission => block.type === 'permission' && !block.outcome);
const requestsOf = (message?: Message) => waitingIn(message).filter(block => block.expiresAt > Date.now());

/** The conversation of the open session, and the field to answer. A cut takes nothing off the screen. */
export function sessionChat(parent: HTMLElement, { terminal, sid, fetcher, draft, agent, waiting, panes, can = () => ({}) }: Options) {
  const doc = parent.ownerDocument;
  const win = doc.defaultView!;
  const banner = Object.assign(doc.createElement('p'), { slot: 'status' });
  banner.setAttribute('role', 'status');
  parent.append(banner);
  let view: string | undefined;
  let revision: unknown;
  let available = false;
  let silent = false;
  let frame = 0;
  let disposed = false;
  let lived = false;
  let discovery: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let refusal: ReturnType<typeof setTimeout> | undefined;
  let unreadable = false;
  let heardLast: string | undefined;

  // Many events of one moment make one drawing.
  const changed = () => { if (!disposed) frame ||= win.requestAnimationFrame(draw); };
  const feed = conversationFeed({ sid, fetcher, changed, receipt: heard, said: (text) => actions.said(text) });
  /** What Claude tells is here: it decides alone, unless the list goes on saying that it cannot be read. A cut takes nothing back. */
  const told = () => {
    if (feed.state === 'live') lived = true;
    // Without a name in the list, a live conversation is the one of Claude.
    return !unreadable && can().claude !== false && (feed.state === 'live' || (lived && ['connecting', 'offline'].includes(feed.state)));
  };
  /** The workstation refuses this conversation of Claude. The other tools say it for a moment, and take a text all the same. */
  const refusedHere = () => can().read === false && can().claude !== false;
  /** A conversation that is refused, or that cannot be read and of which nothing else is said, takes no text blindly. */
  const takesText = () => refusedHere() ? false : can().send ?? (can().read === false ? false : undefined);
  const takes = (request: Permission) => (told() || can().answer !== false) && feed.takes(request);
  /** The requests that wait. Of what was asked before a cut, nobody knows whether it still does. */
  const asking = (messages: readonly Message[]) => stateNow(!messages.length) === 'live' && !feed.reading ? requestsOf(current(messages.at(-1))) : [];
  const given = sessionAnswers(sid, fetcher, terminal, () => ({
    requests: parent.closest('[hidden], [inert]') ? [] : asking(feed.messages).filter(takes), revision: feed.capabilities?.revision,
  }), draw);
  const log = threadView(parent, (byHand) => void feed.askOlder(byHand), given.choose);
  const actions = commands(sid, fetcher, terminal, draft, () => {
    const turn = current(feed.messages.at(-1));
    // Nobody answers what the screen does not show yet.
    const now = stateNow(!feed.messages.length);
    // The field opens once, when all of it is there: a button that closes under a finger drops its press.
    const late = feed.catchingUp && now === 'live';
    const state = feed.unseen || late ? 'connecting' : now;
    const { state: doing = '' } = can();
    return { state, capabilities: feed.capabilities, requests: unreadable ? 0 : requestsOf(turn).length, waiting: !unreadable && waiting(), turn: late ? undefined : turn, sends: told() ? undefined : takesText(), answers: told() ? undefined : can().answer, plain: can().plain, place: feed.place,
      // Once it is refused, its last state may be old: nobody waits for its end, nor for an answer.
      doing: unreadable || refusedHere() && !told() && ['working', 'waiting_background'].includes(doing) ? '' : doing };
  }, draw, () => log.latest());
  const panel = controls(parent, actions, agent);

  /** What waits for the person when this message is the last one: its requests, or without them the word of the list. */
  function asked(last?: Message): readonly string[] {
    // Another request can bear the name of the one before: its end tells them apart.
    const keys = requestsOf(current(last)).map(({ key, expiresAt }) => key + ':' + expiresAt);
    return keys.length || !waiting() ? keys : ['waiting'];
  }

  function heard(data: Fields) {
    if (data.state === 'capabilities') {
      if (revision !== undefined && data.revision !== revision) actions.fenceRevision();
      revision = data.revision;
    }
    actions.reconcile(data);
    given.reconcile(data);
    changed();
  }

  /** How long the list has said that this conversation cannot be read, while nothing more came of it. During a cut its last word is old, and proves nothing. */
  function heed() {
    const refused = refusedHere();
    const last = feed.last?.version;
    const came = last !== heardLast;
    heardLast = last;
    if (!refused || came) unreadable = false;
    if (!refused || came || feed.state !== 'live') {
      clearTimeout(refusal);
      refusal = undefined;
    }
    if (refused && feed.state === 'live') refusal ??= setTimeout(() => { unreadable = true; draw(); }, UNREADABLE_MS);
  }

  function stateNow(empty: boolean): FeedState {
    const { state } = feed;
    if (can().read === false && state !== 'closed' && !told()) return 'unavailable';
    const { mapped, view: shared } = terminal.snapshot();
    if (state !== 'connecting' && state !== 'offline') return state;
    // The workstation opened the terminal and gives no conversation with it, or nobody speaks of one.
    return (mapped && !shared) || (silent && empty && state === 'connecting') ? 'unavailable' : state;
  }

  /** What the page says above the turns: nothing while they come. */
  function say(state: FeedState, empty: boolean) {
    banner.toggleAttribute('data-empty', empty);
    // The site has its own reason, in the language of the page.
    const { refused, status } = terminal.snapshot();
    if (refused) { if (banner.textContent !== status) banner.textContent = status; }
    else if (state === 'live' && given.detachedUnknown(feed.messages.flatMap(message =>
      message.blocks.filter((block): block is Permission => block.type === 'permission')))) setText(banner, 'chat.answer.uncertain');
    else if (state === 'live' && !empty) banner.textContent = '';
    // One sentence until the conversation is drawn.
    else if (state === 'live' && feed.reading) setText(banner, 'chat.feed.connecting');
    else if (state === 'live' && waiting()) setText(banner, 'chat.waiting');
    // Never an empty thread for a session that works: its state is said, and the field says the rest.
    else if (state === 'unavailable' && unreadable) setText(banner, 'chat.shareAgain');
    else if (state === 'unavailable' && takesText() !== undefined) {
      const { label = '', place, read } = can();
      setText(banner, read === undefined ? 'chat.unreadYet' : 'chat.unread', { state: label.charAt(0).toUpperCase() + label.slice(1), place: place ? '\n' + place : '' });
    }
    else setText(banner, `chat.feed.${state === 'connecting' && !empty ? 'offline' : state}`);
  }

  function draw() {
    if (disposed) return;
    win.cancelAnimationFrame(frame);
    frame = 0;
    heed();
    const { messages, older } = feed;
    const state = stateNow(!messages.length);
    const turn = current(messages.at(-1));
    const requests = asking(messages);
    const answerable = requests.filter(takes);
    given.keep(answerable);
    if (state !== 'live') actions.freeze();
    // Keep the transcript through a cut. Only a live feed can confirm a pending request.
    if (state !== 'connecting' && state !== 'offline') available = state === 'live';
    say(state, !messages.length);
    const now = Date.now();
    const pending = waitingIn(turn);
    const shown = pending.filter(block => requests.includes(block) || given.of(block)?.refused);
    log.keep(undefined, () => log.render({ messages, agent: agent(), working: turn !== undefined, older,
      requests: shown, answerable, given: given.of }));
    // The composer reads the catalogue's pending count through waiting().
    panes(available, requests.length);
    panel.render(state === 'closed', !messages.length && banner.textContent !== '' && !actions.unread, state === 'live');
    clearTimeout(expiry);
    const next = Math.min(...requests.map(({ expiresAt }) => expiresAt));
    if (Number.isFinite(next)) expiry = setTimeout(draw, Math.min(next - now, 2 ** 31 - 1));
  }

  const unsubscribe = terminal.subscribe((snapshot) => {
    if (snapshot.writable) actions.thaw();
    else actions.freeze();
    if (snapshot.view !== view) {
      view = snapshot.view;
      silent = false;
      clearTimeout(discovery);
      if (view) discovery = setTimeout(() => { silent = true; feed.silence(); draw(); }, DISCOVERY_MS);
    }
    if (snapshot.ended) {
      feed.close();
      actions.dispose();
      given.dispose();
    } else feed.open(view);
    draw();
  });
  return {
    focus: panel.focus,
    /** The person comes back to read: no field opens the keyboard of a phone. */
    read: log.focus,
    get questions(): Questions {
      const cut = available && (feed.state === 'connecting' || feed.state === 'offline');
      return { shown: asked(feed.messages.at(-1)), all: asked(feed.last), coming: feed.coming, cut };
    },
    /** The page knows that this session has no conversation. One that is on its way is not missing. */
    get none() { return stateNow(!feed.messages.length) === 'unavailable'; },
    /** The page knows that nothing waits for the person. A cut says nothing of it. */
    get settled() { return feed.state === 'live' && !feed.reading && !asked(feed.last).length; },
    /** The list says something else of this session. */
    changed,
    dispose() {
      disposed = true;
      unsubscribe();
      feed.dispose();
      win.cancelAnimationFrame(frame);
      clearTimeout(discovery);
      clearTimeout(expiry);
      clearTimeout(refusal);
      actions.dispose();
      given.dispose();
      parent.replaceChildren();
    },
  };
}
