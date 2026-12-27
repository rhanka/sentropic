// SPDX-License-Identifier: Apache-2.0
import { delivery, LOOK_MS } from '../messages/delivery.js';
import { mailKey } from '../messages/journal.js';
import type { Messages } from '../messages/index.js';
import type { PlainScreen } from '../terminal/screen.js';
import { TEXTS } from '../terminal/texts.js';
import { visible, visibleLine } from '../terminal/visible.js';
import type { PeerMessage, Session } from '../types.js';
import { createReplyBudget } from './budget.js';
import { reviews } from './reviews.js';
import { createSendHand } from './send.js';
import type { ConductorSettings } from './settings.js';
import type { Conductor } from './types.js';

export type { Conductor } from './types.js';

export interface ConductorOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly settings: ConductorSettings;
  readonly messages: Messages;
  readonly screen: Pick<PlainScreen, 'line'>;
  readonly mask: (text: string) => string;
  /** What a regular look is about. The model is not called while it stays the same. */
  readonly state: () => string;
}

const SEAT_EVERY = 6, GAP_MS = 30_000, FAILURES = 3, AT_ONCE = 10, MINUTE = 60_000;
const MESSAGE_BYTES = 16 * 1024;

/** Each line of the text is marked, so that a message cannot write the end of its own frame. */
const framed = ({ from, at, text }: PeerMessage): string => [`Message from ${visibleLine(from)}, ${visibleLine(at)}, signature verified:`,
  ...visible(Buffer.from(text).subarray(0, MESSAGE_BYTES).toString('utf8')).split('\n').map((line) => `| ${line}`)].join('\n');

/** The seat poll drives listed reviews independently of messages and model turns. */
export function createConductor({ settings, messages, screen, mask, state, env = process.env }: ConductorOptions): Conductor {
  let jobs: ReturnType<typeof reviews> | undefined;
  const results: string[] = [];
  let session: Session | null = null, budget = createReplyBudget(settings), queue: PeerMessage[] = [];
  let reader: ReturnType<typeof delivery> | undefined, held: boolean | null = null, trouble = '';
  /** The seat was read, and this conductor holds it, perhaps under an older address. Without the seat it says nothing. */
  let free = false, seatSaid = '', mineBefore = new Set<string>();
  let every = settings.everyMinutes || 20, ticking = settings.everyMinutes > 0, timer: NodeJS.Timeout | undefined, look: NodeJS.Timeout | undefined;
  let tick = false, busy = false, paused = false, looking = false, looks = 0, failures = 0, freeAt = 0, waker = new AbortController();
  /** The state at the last look that worked, and at the one that runs. */
  let seen: string | null = null, looked: string | null = null, told: string | null = null;
  /** The messages of this turn that have no answer yet. Null in the other turns. */
  let waiting: PeerMessage[] | null = null;
  const cost = { requests: 0, input: 0, output: 0 };

  const answering = (): boolean => queue.length > 0 && Date.now() >= freeAt;
  const full = (used: string | null): string | null => used && TEXTS.budgetReached(used);
  /** Something waits. The budget says once that it is reached. */
  const allowed = (): boolean => {
    const used = budget.turn(Date.now());
    if (used && used !== told) screen.line('warning', full(used)!);
    told = used;
    return used === null;
  };
  const due = (): boolean => !paused && !busy && free && (tick || answering() || !!results.length) && allowed();
  const ring = (): void => { if (due()) waker.abort(); };

  function plan(): void {
    clearInterval(timer);
    timer = ticking ? setInterval(() => {
      if (paused) return;
      // A look that comes during an answer is dropped, not kept for later.
      if (busy) return screen.line('notice', TEXTS.loopSkipped);
      // A message wakes stp by itself: it never waits for this look.
      if (seen === state()) return;
      tick = true;
      ring();
    }, every * MINUTE) : undefined;
  }

  async function checkSeat(poll = false): Promise<string> {
    const seat = await messages.seat().catch((error: unknown) => { free = false; held = null; jobs?.observe(); throw error; });
    const { mine, holder, until } = seat;
    if (poll) jobs?.poll(seat);
    else jobs?.observe(seat);
    free = mine || (holder !== null && mineBefore.has(holder));
    const text = mine ? TEXTS.seatHeld(until) : TEXTS.seatNotHeld(holder && visibleLine(holder), !free);
    if (`${mine} ${holder}` !== seatSaid) screen.line('notice', text);
    [held, seatSaid] = [mine, `${mine} ${holder}`];
    return text;
  }

  let checking = false;
  async function lookNow(): Promise<void> {
    const mine = session;
    // A slow inbox must not postpone the seat check of a running review.
    if (jobs && !checking && mine) {
      checking = true;
      void checkSeat(true).then(ring, error => screen.line('warning', TEXTS.messagesTrouble(String(error))))
        .finally(() => { checking = false; });
    }
    if (looking || !mine) return;
    looking = true;
    try {
      if (await reader!.poll() < 0 || session !== mine) return;
      if (!jobs && (!free || queue.length > 0 || looks % SEAT_EVERY === 0)) await checkSeat();
      looks += 1;
      trouble = '';
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      if (cause !== trouble) screen.line('warning', TEXTS.messagesTrouble(cause));
      trouble = cause;
    } finally { looking = false; }
    ring();
  }

  const hand = createSendHand({
    messages, screen, mask, budget: () => budget,
    async seat() {
      const why = await checkSeat().catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      if (free) return null;
      // The seat went during the turn: what has no answer waits again, and the turn ends.
      if (waiting) { queue.unshift(...waiting); waiting = []; }
      return why;
    },
    session: () => session!,
    recipient: to => !waiting || to === settings.coordinator || waiting.some(message => message.from === to),
    reserved(to) {
      const prior = waiting;
      const remaining = prior && prior.filter(({ from }) => from !== to);
      waiting = remaining;
      return () => { if (waiting === remaining) waiting = prior; };
    },
  });

  return {
    hand,
    serve(next) {
      if (settings.list?.jobs.length) jobs = reviews(settings.list, next.folder, env, screen, () => messages.seat(),
        text => { results.push(text); ring(); });
      const past = next.exchanges();
      [session, budget, queue, seen] = [next, createReplyBudget(settings, past, next.work()), [], null];
      free = false;
      mineBefore = new Set(next.addresses().map(({ instance }) => instance));
      reader?.stop();
      reader = delivery(next, messages, screen, message => queue.push(message));
      clearInterval(look);
      look = setInterval(() => { void lookNow(); }, LOOK_MS);
      plan();
      void lookNow();
    },
    wake() {
      if (waker.signal.aborted) waker = new AbortController();
      ring();
      return waker.signal;
    },
    take() {
      if (!due()) return null;
      if (results.length) {
        // No signed sender, reply credit or new recipient for a review.
        waiting = [];
        return { text: results.shift()!, origin: { from: 'messages', messages: [] } };
      }
      if (answering()) {
        const some = queue.splice(0, AT_ONCE);
        for (const { from } of some) budget.received(from);
        waiting = some;
        return { text: some.map(framed).join('\n\n'), origin: { from: 'messages', messages: some.map(({ box, id, from }) => ({ box, id, from })) } };
      }
      tick = false;
      looked = state();
      return { text: TEXTS.loopPrompt(new Date().toISOString()), origin: { from: 'loop' } };
    },
    began() {
      busy = true;
      reader?.pause();
      budget.worked({ turns: 1 }, Date.now());
    },
    ended(status) {
      busy = false;
      if (status !== 'done' && waiting?.length && session) {
        // The prompt removes its batch from the journal's displayed set before the model runs.
        const { displayed } = session.mail();
        queue.unshift(...waiting.filter(message => displayed.has(mailKey(message))));
      }
      void reader?.resume();
      waiting = null;
      freeAt = Date.now() + GAP_MS;
      if (status === 'done') { failures = 0; paused = false; seen = looked ?? seen; } else seen = null; // what failed is looked at again
      looked = null;
      if (status !== 'failed' || (failures += 1) < FAILURES || paused) return;
      paused = true;
      tick = false;
      screen.line('warning', TEXTS.loopStopped(FAILURES));
    },
    spent(more) {
      for (const name of ['requests', 'input', 'output'] as const) cost[name] += more[name];
      budget.worked({ tokens: more.input + more.output }, Date.now());
    },
    turnRefusal: () => full(budget.turn(Date.now())),
    callRefusal: () => full(budget.call(Date.now())),
    finished: (calls) => waiting?.length === 0 && calls.every((name) => name === hand.name),
    status: () => ({ ...cost, seat: held, everyMinutes: ticking && !paused ? every : 0 }),
    loop(word) {
      const minutes = /^\d{1,4}$/.test(word) ? Number(word) : 0;
      if (minutes > 0) every = minutes;
      else if (word !== '' && word !== 'on' && word !== 'off') return TEXTS.loopUsage;
      if (word !== '') {
        if (word === 'off') void jobs?.stop();
        [ticking, paused, tick, failures] = [word !== 'off', false, false, 0];
        plan();
      }
      return TEXTS.loopState(ticking && !paused ? every : 0, queue.length);
    },
    async seat() {
      const text = await checkSeat();
      return `${TEXTS.address(messages.name() ?? TEXTS.unknownSender, process.pid, session?.folder ?? '')}\n${text}`;
    },
    interrupt() { void jobs?.stop(); },
    async stop() { reader?.stop(); clearInterval(timer); clearInterval(look); session = null; await jobs?.stop(); },
  };
}
