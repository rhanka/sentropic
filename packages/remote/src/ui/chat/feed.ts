import { olderTurns } from './history.ts';
import type { OlderState } from './history.ts';
import { above, distinct, joined, projection, stopsShort, tellsAgain } from './model.ts';
import type { Message, Permission, Projection } from './model.ts';
import { connectChat } from './reader.ts';
import type { ChatEvent, FeedState, Fields } from './reader.ts';

export const QUALIFIED = 'installed-qualified';
// A card keeps a link to the live source so a gesture cannot cross revisions.
const revisions = new WeakMap<Permission, () => unknown>();
export const revisionOf = (request: Permission) => revisions.get(request)?.();
/** A new reading replaces the one on screen in one drawing, once nothing more comes for this long. */
export const QUIET_MS = 150;
const FIRST_MS = 1000;
export const LONGEST_MS = 3000;
/** The longest wait for what was written before: the workstation says a place, and the site can hold fewer events than that. */
export const OWED_MS = 15_000;
/** Another view can follow the one that the site closes. Until then nothing is erased. */
export const CLOSED_MS = 3000;
/** The older pages that one gesture can ask for, when the first ones are already on screen. */
const PAGES = 8;
/** The workstation says the place of the last event that was written before it began to tell. The first place is its own word. */
const beganWithOneQuestion = (source: Fields | undefined) => typeof source?.liveBoundary === 'number' && source.liveBoundary <= 2;

interface Options {
  readonly sid: string;
  readonly fetcher: typeof fetch;
  /** What to draw is not the same any more. */
  changed(): void;
  /** Each status and each receipt, once. */
  receipt(data: Fields): void;
  /** A new message of the person has just come, live: no older page and no reading that is told again. */
  said?(text: string): void;
}

/**
 * The conversation of one session, through every cut. What is on screen stays there: after a conflict
 * or a long absence the site tells the last turns again, and they take the place of the former ones at
 * once, under the older turns that are already read.
 */
export function conversationFeed({ sid, fetcher, changed, receipt, said }: Options) {
  let state: FeedState = 'connecting';
  let view: string | undefined;
  // What was told to this view: the word of the workstation on itself, and the handles of its requests. Nothing that was told to a
  // former one counts: another program can be there by now, and the site forgot these handles.
  let word: Fields | undefined;
  let generation = 0;
  let place = {};
  // A complete replay may contain the same handle and revision. It must not
  // inherit a gesture still waiting for the previous view's control grant.
  const offerVersion = () => generation + '/' + (Number.isSafeInteger(word?.revision) ? word!.revision : '');
  let handles = new Set<string>();
  let cursor: string | undefined;
  let stop: (() => string | undefined) | undefined;
  let closing: ReturnType<typeof setTimeout> | undefined;

  let live = projection();
  // The reading that will replace `live`. Nothing of it is on screen yet.
  let incoming: Projection | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  // The last reading is over and told no turn: `live` is empty, and the turns on screen are all in `earlier`.
  let silent = false;
  // A reading was thrown away before it was whole: the next one begins at the start, and not at the place where that one stopped.
  let lost = false;
  // A full reading was asked for, as the one before stopped inside the turns on screen. It is asked for once.
  let asked = false;
  // How many events, written before the workstation began to tell, are still to come. Each of these turns opens and ends again on its way.
  let owed = 0;
  let begun = false;
  let overdue: ReturnType<typeof setTimeout> | undefined;
  let owedLimit: ReturnType<typeof setTimeout> | undefined;

  // Above the live turns: the older pages of this view, and above them what was read before it.
  let earlier: ReturnType<typeof above> = { messages: [], near: true, shown: [] };
  let pages: (readonly Message[])[] = [];
  let before: string | null | undefined;
  let asking: AbortController | undefined;
  // The person knows of the request: they made it, or older turns were on offer.
  let shown = false;
  let answer: 'failed' | 'refused' | undefined;
  // There was no conversation to read here. When one comes with a single question already written, nothing was said
  // before it: `first`. With more than that, the person has only shared it late.
  let empty = false;
  let first: string | undefined;

  /** Everything above the live turns, then these ones. */
  function under(turns: readonly Message[]): Message[] {
    const read = joined([...pages, turns]);
    if (earlier.near || !earlier.messages.length || !read.length) return distinct(joined([earlier.messages, read], true));
    // Nothing proves that what was read before goes on here. It can be the same answer: two parts, two names.
    return distinct([...earlier.messages, { ...read[0], gap: true }, ...read.slice(1)]);
  }
  const messages = () => under(live.messages);

  /** What a cut leaves unanswered did not come. That stays said, with the way to ask again, and so does what the site cannot give. */
  function forgetPages() {
    if (asking) answer = 'failed';
    asking?.abort();
    asking = before = undefined;
    pages = [];
  }

  /** The older turns stay on screen. The next request starts again from the live conversation. */
  function keepPages() {
    earlier = { messages: under([]), near: earlier.near || pages.length > 0, shown: messages() };
    forgetPages();
  }

  function clearTimers() {
    clearTimeout(quiet);
    clearTimeout(limit);
    limit = undefined;
  }

  /** What is on screen stays as it is. */
  function drop() {
    clearTimers();
    owe(0);
    incoming = cursor = undefined;
    silent = !live.messages.length;
    lost = true;
  }

  /** Without a link nothing more comes: a reading that is not whole is thrown away. */
  function cut() {
    replace(false);
    if (incoming) drop();
  }

  /** Ends the reading that is on its way, once it is whole. When its time is `over` it always ends, whatever came. */
  function replace(over: boolean) {
    if (!incoming) return;
    const shown = messages();
    const told = incoming.messages;
    // Before it has come back to the last words on screen, a person would lose the line that they read.
    const whole = told.length > 0 && tellsAgain(told, shown);
    const end = whole ? undefined : stopsShort(told, shown);
    // The end of the conversation is still on its way: its turns would scroll by. `owe` has its own limit, and comes back here.
    if (owed && (!over || !told.length || end !== undefined)) return;
    if (!over && !whole) return;
    if (end !== undefined && !asked) {
      asked = true;
      drop();
      halt();
      connect();
      return;
    }
    clearTimers();
    forgetPages();
    silent = !told.length && (shown.length > 0 || !incoming.capabilities);
    // An empty reading never erases a conversation.
    if (silent) earlier = { messages: shown, near: false, shown };
    else {
      // Asked twice, the source stops at the same place: it is believed, and nothing of the former end is mixed with it.
      earlier = above(shown.slice(0, end), told);
      asked = false;
      if (empty && !told[0]?.gap && beganWithOneQuestion(incoming.capabilities)) first = told[0]?.key;
      empty = false;
    }
    live = incoming;
    incoming = undefined;
    changed();
  }

  function settle() {
    clearTimeout(quiet);
    quiet = setTimeout(() => replace(false), QUIET_MS);
    if (limit !== undefined) return;
    limit = setTimeout(() => { limit = undefined; replace(true); changed(); }, owed || messages().length ? LONGEST_MS : FIRST_MS);
    changed();
  }

  /** Without one more of them for a while, nobody waits for the others. A live event looks like one of them: it never moves the limit. */
  function owe(count: number) {
    clearTimeout(overdue);
    owed = count;
    if (!owed) {
      clearTimeout(owedLimit);
      owedLimit = undefined;
      return;
    }
    const giveUp = () => { owe(0); replace(true); changed(); };
    overdue = setTimeout(giveUp, LONGEST_MS);
    owedLimit ??= setTimeout(giveUp, OWED_MS);
  }

  function apply(event: ChatEvent) {
    const { state, approvalId } = event.type === 'status' ? event.data : {};
    if (state === 'approval_offers') {
      const { approvalIds: ids } = event.data;
      const cards = (incoming ?? live).messages.flatMap(({ blocks }) => blocks.flatMap(block =>
        block.type === 'permission' && block.card ? [block.card.approvalId] : []));
      // A new handle needs its full card. Suppression leaves the card in the projection.
      if (!Array.isArray(ids) || ids.some(id => !cards.includes(id))) throw new Error('Refresh approval cards');
      handles = new Set(ids);
      changed();
      return;
    }
    if (state === 'capabilities') word = event.data;
    if (state === 'approval_required' && typeof approvalId === 'string') handles.add(approvalId);
    // What was told to a former view, and is told again to this one, counts from now on.
    if (!(incoming ?? live).apply(event)) { if (state) changed(); return; }
    // The first word of a new reading gives their number. A later one comes behind them.
    if (state === 'capabilities') {
      owe(begun ? 0 : Math.max(0, Number(event.data.liveBoundary ?? 1) - 1));
      begun = true;
      // The time to wait counts from this word.
      if (owed) { clearTimeout(limit); limit = undefined; }
    } else if (!event.streamId.startsWith('view:')) {
      begun = true;
      if (owed) owe(owed - 1);
    }
    if (event.type === 'status') receipt(event.data);
    // The source speaks after all. It can tell again what is on screen: this is read as a whole, with a new limit.
    if (silent && (live.messages.length || !messages().length)) {
      silent = false;
      incoming = live;
      live = projection();
    }
    if (incoming) settle(); else changed();
  }

  function forgetWord() {
    generation++;
    place = {};
    word = undefined;
    handles = new Set();
  }

  function erase() {
    clearTimeout(closing);
    clearTimers();
    owe(0);
    begun = false;
    forgetPages();
    forgetWord();
    earlier = { messages: [], near: true, shown: [] };
    live = projection();
    incoming = cursor = answer = first = undefined;
    empty = silent = lost = asked = false;
  }

  function connect(from?: string) { if (view) stop = connectChat(fetcher, sid, view, consumer, from); }

  function halt() {
    clearTimeout(closing);
    const last = stop?.();
    stop = undefined;
    return last;
  }

  const consumer = {
    state(value: FeedState) {
      clearTimeout(closing);
      if (value === 'offline' || value === 'closed') cut();
      if (value === 'closed') closing = setTimeout(() => { erase(); state = 'closed'; changed(); }, CLOSED_MS);
      state = value === 'closed' ? 'offline' : value;
      empty ||= value === 'unavailable' && !messages().length;
      changed();
      return lost;
    },
    start({ continued, truncated, events }: { readonly continued: boolean; readonly truncated: boolean; readonly events: readonly ChatEvent[] }) {
      lost = false;
      forgetWord();
      keepPages();
      if (!continued) {
        // The same turns told again, and nothing else: the thread does not move.
        if (live.continues(events)) { clearTimers(); incoming = undefined; } else {
          incoming = projection(truncated && events.length > 0);
          owe(0);
          begun = silent = false;
          // Its time counts from here, also when an event is refused.
          clearTimers();
          settle();
        }
      }
      for (const event of events) apply(event);
    },
    apply(event: ChatEvent) {
      const fresh = event.type === 'status' && event.data.state === 'user_message' && event.data.truncated !== true && !incoming && !silent &&
        !messages().some(({ key }) => key === 'user:' + event.streamId);
      apply(event);
      if (fresh) said?.(String((event.data.message as Fields).content));
    },
    receipt,
  };

  const older = (): OlderState => {
    const [top] = messages();
    if (!top || top.key === first) return 'none';
    if (answer === 'refused') return 'refused';
    if (state !== 'live' || incoming || before === null) return 'none';
    if (asking && shown) return 'loading';
    return answer ?? (before === undefined ? 'unknown' : 'offered');
  };

  return {
    /** Another view of the same session, or none while there is no link: the page keeps its place. */
    open(next: string | undefined) {
      if (next === view) return;
      const last = halt();
      cut();
      cursor = lost ? undefined : last ?? cursor;
      view = next;
      forgetWord();
      if (view) connect(cursor);
      else { state = 'offline'; changed(); }
    },
    /** Nothing of the conversation stays in the page. */
    close() {
      halt();
      erase();
      view = undefined;
      state = 'closed';
      changed();
    },
    dispose() { halt(); erase(); },
    /** Nobody spoke of a conversation for long enough: there is none yet. */
    silence() { empty ||= !messages().length; },
    /** Asks for older turns, until one shows at the top. Without a gesture nothing says so before the answer. */
    async askOlder(byHand = true) {
      const offer = older();
      if (!view || !['unknown', 'offered', 'failed'].includes(offer)) return;
      shown = byHand || offer !== 'unknown';
      if (asking) { changed(); return; }
      const request = asking = new AbortController();
      const [top] = messages();
      const covered = earlier.messages.length > 0;
      let restarted = false;
      answer = undefined;
      changed();
      for (let count = 0; count < PAGES && before !== null; count++) {
        const page = await olderTurns(fetcher, sid, view, before, request.signal);
        if (asking !== request) return;
        if (page.kind === 'restart' && !restarted) {
          restarted = true;
          asking = undefined;
          keepPages();
          asking = request;
          continue;
        }
        if (page.kind !== 'page') {
          answer = page.kind === 'none' ? 'refused' : 'failed';
          break;
        }
        before = page.before;
        if (!page.messages.length) continue;
        pages = [page.messages, ...pages];
        if (earlier.messages.length) earlier = above(earlier.shown, joined([...pages, live.messages]));
        if (!earlier.messages.length && (!covered || messages()[0].key !== top.key)) break;
      }
      asking = undefined;
      changed();
    },
    get messages() { return messages(); },
    /** Another object as soon as the conversation is read again. */
    get place() { return place; },
    /** The last message that came, also when it is not on screen yet. */
    get last() { return incoming?.messages.at(-1) ?? messages().at(-1); },
    get older() { return older(); },
    get capabilities() { return (incoming ?? live).capabilities; },
    /** Whether this request can be answered here: the workstation shows its requests whole and takes the answers, and the site has this handle. */
    takes(request: Permission) {
      const { card, expiresAt } = request;
      revisions.set(request, offerVersion);
      return card !== undefined && handles.has(card.approvalId) &&
        !!card.approvalId.trim() && /^[a-f0-9]{64}$/i.test(card.argsDigest) &&
        Number.isSafeInteger(word?.revision) && Number(word?.revision) >= 0 && Number.isFinite(expiresAt) && expiresAt > Date.now() &&
        word?.completePermissionContext === QUALIFIED && word.permissionResponse === QUALIFIED;
    },
    /** The last turns are on their way: they show in one drawing. */
    get reading() { return incoming !== undefined; },
    /** The same, for a few seconds at most: a source that tells nothing more keeps nobody waiting. */
    get coming() { return limit !== undefined; },
    /** Some of them have come, and the screen does not show them yet. */
    get unseen() { return incoming !== undefined && incoming.messages.length > 0; },
    /** What was written before still comes, also when a part of it is on screen: its last turn is not the one of now. */
    get catchingUp() { return owed > 0; },
    /** Before the first word of the source, `connecting`. */
    get state(): FeedState {
      const { capabilities } = this;
      return state !== 'live' ? state : !capabilities ? 'connecting' : capabilities.structuredDeltas === QUALIFIED ? 'live' : 'unavailable';
    },
  };
}
export type ConversationFeed = ReturnType<typeof conversationFeed>;
