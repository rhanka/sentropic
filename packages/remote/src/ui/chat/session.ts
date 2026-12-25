import { action } from '../session-controls/view.ts';
import { setText } from '../i18n/text.ts';
import type { Questions, openTerminal } from '../terminal/view.ts';
import { answers } from './answers.ts';
import { commands } from './commands.ts';
import { controls } from './controls.ts';
import type { Draft } from './drafts.ts';
import { conversationFeed } from './feed.ts';
import type { Message, Permission } from './model.ts';
import type { FeedState, Fields } from './reader.ts';
import { threadView } from './thread.ts';

/** A site that says nothing for this long about a new session has no conversation to show. */
const DISCOVERY_MS = 5000;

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
  /** The list says that this session is at rest. */
  idle(): boolean;
  /** The person goes to the terminal, to answer what the agent asks. */
  answer(inspect: boolean): void;
  /** Whether a conversation can be read here, and how many requests wait in it. */
  panes(available: boolean, requests: number): void;
}

/** The turn that goes on: its end has not been told, also while nothing comes. */
const current = (last?: Message) => last?.end === undefined ? last : undefined;
const requestsOf = (message?: Message) =>
  (message?.blocks ?? []).filter((block): block is Permission => block.type === 'permission' && !block.outcome && block.expiresAt > Date.now());

/** The conversation of the open session, and the field to answer. A cut takes nothing off the screen. */
export function sessionChat(parent: HTMLElement, { terminal, sid, fetcher, draft, agent, waiting, idle, answer, panes }: Options) {
  const doc = parent.ownerDocument;
  const win = doc.defaultView!;
  const banner = Object.assign(doc.createElement('p'), { slot: 'status' });
  banner.setAttribute('role', 'status');
  parent.append(banner);
  let view: string | undefined;
  let revision: unknown;
  let available = false;
  let silent = false;
  let answering = false;
  let frame = 0;
  let discovery: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  // Many events of one moment make one drawing.
  const changed = () => { frame ||= win.requestAnimationFrame(draw); };
  const feed = conversationFeed({ sid, fetcher, changed, receipt: heard, disconnected: () => given.cut() });
  /** The requests that wait. Of what was asked before a cut, nobody knows whether it still does. */
  const asking = (messages: readonly Message[]) => stateNow(!messages.length) === 'live' && !feed.reading ? requestsOf(current(messages.at(-1))) : [];
  const eligible = (requests: readonly Permission[]): Permission[] => requests.length === 1 && agent() === 'Claude' && terminal.snapshot().mapped ? requests.filter(feed.takes).filter(given.compatible) : [];
  const given = answers(sid, fetcher, terminal, () => ({
    requests: doc.hidden || parent.closest('[hidden], [inert]') ? [] : eligible(asking(feed.messages)), revision: feed.capabilities?.revision,
  }), draw);
  // Keep the control action above the scrollable conversation.
  const take = action(parent, 'control.take', () => terminal.acquire(), 'primary');
  take.classList.add('remote-touch', 'remote-chat-take');
  take.hidden = true;
  const log = threadView(parent, (byHand) => void feed.askOlder(byHand), answer, given.choose);
  const actions = commands(sid, fetcher, terminal, draft, () => {
    const turn = current(feed.messages.at(-1));
    // Nobody answers what the screen does not show yet.
    const state = feed.unseen ? 'connecting' : stateNow(!feed.messages.length);
    return { state, capabilities: feed.capabilities, requests: requestsOf(turn).length, waiting: waiting(), turn };
  }, draw, () => log.latest());
  const inspect = action(parent, 'chat.answer.open', () => answer(true), 'ghost');
  inspect.classList.add('remote-touch');
  const panel = controls(parent, actions, agent);
  const reconnecting = () => available && (feed.state === 'connecting' || feed.state === 'offline');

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

  function stateNow(empty: boolean): FeedState {
    const { state } = feed;
    const { mapped, view: shared } = terminal.snapshot();
    if (state !== 'connecting' && state !== 'offline') return state;
    // The workstation opened the terminal and gives no conversation with it, or nobody speaks of one.
    return (mapped && !shared) || (silent && empty && state === 'connecting') ? 'unavailable' : state;
  }

  /** What the page says above the turns: nothing while they come. */
  function say(state: FeedState, empty: boolean) {
    // A refusal has its own sentence at the top of the page, and nothing is on its way any more.
    if (reconnecting() || (state === 'live' && !empty) || terminal.snapshot().refused) banner.textContent = '';
    else if (state === 'live' && feed.reading) setText(banner, 'chat.feed.connecting');
    else setText(banner, `chat.feed.${state === 'connecting' && !empty ? 'offline' : state}`);
  }

  function draw() {
    win.cancelAnimationFrame(frame);
    frame = 0;
    const { messages, older } = feed;
    const state = stateNow(!messages.length);
    const turn = current(messages.at(-1));
    const requests = asking(messages);
    const answerable = eligible(requests);
    given.keep(answerable);
    const control = terminal.snapshot();
    const needsControl = control.epoch === undefined && answerable.some(request => given.of(request)?.step === 'unsent');
    take.hidden = !needsControl || !control.canAcquire;
    answering = requests.length > 0 && requests.every(request => given.of(request) !== undefined);
    if (state !== 'live') actions.freeze();
    // A cut is not an answer: what is on screen stays there.
    if (state !== 'connecting' && state !== 'offline') available = state === 'live';
    say(state, !messages.length);
    log.keep(undefined, () => log.render({ messages, agent: agent(), working: turn !== undefined, older, requests, answerable, needsControl, given: given.of,
      revision: feed.capabilities?.revision, reachable: control.mapped, detached: given.detached(messages) }));
    inspect.hidden = !control.mapped || requests.length > 0 ||
      !(state === 'unavailable' || (state === 'live' && waiting() && !feed.reading));
    // The session can report idle before the conversation records the end of the turn.
    panel.render(state === 'closed', requests.length > 0, idle() && control.epoch === undefined);
    panes(available, requests.length);
    clearTimeout(expiry);
    const next = Math.min(...requests.map(({ expiresAt }) => expiresAt));
    if (Number.isFinite(next)) expiry = setTimeout(draw, Math.min(next - Date.now() + 1, 2 ** 31 - 1));
  }

  function obscured() {
    if (given.keep([])) changed();
  }
  const visibility = () => { if (doc.hidden) obscured(); };
  doc.addEventListener('visibilitychange', visibility);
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
      given.cut();
    } else feed.open(view);
    draw();
  });
  return {
    obscured,
    focus: panel.focus,
    /** The person comes back to read: no field opens the keyboard of a phone. */
    read: log.focus,
    get reconnecting() { return reconnecting(); },
    get questions(): Questions {
      const cut = reconnecting();
      return { shown: asked(feed.messages.at(-1)), all: asked(feed.last), coming: feed.coming, cut };
    },
    get answering() { return answering; },
    get reacquires() { return actions.blocked() === 'reacquire'; },
    /** The page knows that this session has no conversation. One that is on its way is not missing. */
    get none() { return stateNow(!feed.messages.length) === 'unavailable'; },
    /** The page knows that nothing waits for the person. A cut says nothing of it. */
    get settled() { return feed.state === 'live' && !feed.reading && !asked(feed.last).length; },
    /** The list says something else of this session. */
    changed,
    dispose() {
      doc.removeEventListener('visibilitychange', visibility);
      unsubscribe();
      feed.dispose();
      win.cancelAnimationFrame(frame);
      clearTimeout(discovery);
      clearTimeout(expiry);
      actions.dispose();
      given.dispose();
      parent.replaceChildren();
    },
  };
}
