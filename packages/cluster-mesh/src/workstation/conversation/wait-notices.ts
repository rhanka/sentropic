import { randomBytes } from 'node:crypto';
import type { ClaudeSession } from './claude-session.js';
import type { TurnEvent } from './claude-turns.js';
import type { LiveAsk } from './live-text.js';
import { details, SEND_ANSWERS, unknown, type Details, type QuestionShape } from './approval.js';
import type { SxPermission } from '../../trunk/index.js';
import { screenedEvent } from './wire-screen.js';

const MONTH = 30 * 24 * 60 * 60 * 1000;
// The local clocks must agree on the wait start within one second. A
// publication must fall between that session transition and this reading.
export const START_SKEW_MS = 1_000;
const FRESH_MS = 3_000;
// Even on an active watch the first write can miss. Allow one refresh
// and one poll for the first card. Valid evidence still leaves immediately.
const REFRESH_WAIT_MS = 1_250;
let serial = randomBytes(8).readBigUInt64BE();

type Wait = {
  stamp: number;
  reason: string;
  readings: number;
  fallbackAt?: number;
  since?: number;
  signature?: string;
  requestId?: string;
  ambiguous: boolean;
  separate: boolean;
  shown?: boolean;
};
type Open = { turnId: string; displayId: string; own: boolean; shown: boolean; requestId?: string; expiresAt?: number };
type Offer = { content: Details; until: number; exact?: Details };

const signature = (request: NonNullable<ReturnType<typeof details>>) =>
  [request.prompt, request.content.toolName, request.content.argsDigest].join(':');

export function waiting(session: ClaudeSession): boolean {
  return session.status === 'waiting' && (session.waitingFor === 'permission prompt' || session.waitingFor === 'input needed') &&
    Number.isSafeInteger(session.statusUpdatedAt) && session.statusUpdatedAt! > 0;
}

/** Only a delivered notice is open. Offers are recomputed from this poll's
 * evidence, never queued behind credit, a transcript page or a failed pin. */
export class WaitNotices {
  #wait?: Wait;
  #opening = true;
  #retired = 0;
  #offer?: Offer;
  #open?: Open;
  #shown?: string;
  volatile = false;

  constructor(private readonly canAnswer: () => boolean) {}

  get ready() { return !!this.#offer && !this.#open?.shown; }
  get blocked() { return !!(this.#wait || this.#offer || this.#open); }
  get settling() { return this.#wait && this.#wait.readings <= 2 && !this.#wait.shown; }

  fresh(now: number) { return !!this.#offer && now < this.#offer.until; }

  restart() {
    this.#open = this.#offer = this.#shown = undefined;
    this.#opening = true;
    if (this.#wait) {
      this.#wait.readings = 0;
      this.#wait.shown = undefined;
    }
    this.volatile = false;
  }

  observe(session: ClaudeSession, file: LiveAsk | null, prompt: string, now: number, poll: boolean): TurnEvent[] {
    if (file?.pid !== undefined && file.pid !== session.pid) file = null;
    const valid = waiting(session);
    const stamp = session.statusUpdatedAt!;
    const reason = session.waitingFor!;
    const changed = !valid || stamp !== this.#wait?.stamp || reason !== this.#wait?.reason;
    if (changed) {
      this.#retired = Math.max(this.#retired, this.#wait?.since ?? 0, this.#wait?.stamp ?? 0);
      this.#wait = valid ? { stamp, reason, readings: 0, separate: false, ambiguous: false } : undefined;
    }
    const previous = this.#offer;
    this.#offer = undefined;
    const wait = this.#wait;
    const opening = this.#opening;
    this.#opening = false;
    if (!wait) return this.end();
    if (poll) {
      if (!wait.readings && (opening || !file || now - stamp > 500)) wait.fallbackAt = now + REFRESH_WAIT_MS;
      wait.readings++;
    }
    // A rename can invalidate one read. Preserve only an already displayed
    // card, consuming the last offer so a second miss cannot extend it.
    if (!changed && !file && this.#open?.shown && previous && now < previous.until) return [];

    // The one-second windows of consecutive waits can overlap. A refresh
    // seen in the future cannot become trustworthy as the clock catches up.
    if (file && file.at > now) wait.ambiguous = true;
    if (file && file.since > this.#retired && file.at >= stamp && Math.abs(file.since - stamp) <= START_SKEW_MS &&
        file.at <= now && now - file.at < FRESH_MS) {
      wait.since ??= file.since;
      const request = file.asks.length === 1 ? details(file.asks[0], session.cwd) : null;
      if ((!request && file.asks.length > 0) || file.since !== wait.since) wait.ambiguous = true;
      if (request) {
        const { content } = request;
        const key = signature(request);
        const id = request.id || undefined;
        if (wait.signature === undefined) {
          wait.signature = key;
          wait.requestId = id;
        } else if (key !== wait.signature) {
          wait.ambiguous = true;
        } else if (id !== wait.requestId) {
          // A failed question listener can withdraw its ID for this wait only once.
          if (wait.requestId && !id && content.toolName === 'AskUserQuestion') wait.requestId = undefined;
          else wait.ambiguous = true;
        }
        // The transcript can still be one user message behind the session.
        if (!wait.ambiguous && (!prompt || request.prompt === prompt)) {
          const exact = SEND_ANSWERS && file.pid === session.pid && this.canAnswer() ? request.exact : undefined;
          this.#offer = { content, exact, until: file.at + FRESH_MS };
        }
      }
    }
    // Credit and history can trigger extra reads before the next plugin tick.
    const settling = wait.fallbackAt && !wait.shown ? now < wait.fallbackAt : this.settling;
    if (!this.#offer && !settling) {
      this.#offer = { content: unknown(reason), until: Infinity };
    }
    return changed || (this.#open && this.#shown !== this.#description()) ? this.end() : [];
  }

  #description() { return JSON.stringify(this.#offer?.exact ?? this.#offer?.content); }

  current(id: string, now: number) {
    const wait = this.#wait;
    return !!wait && !wait.ambiguous && wait.requestId === id &&
      this.#open?.requestId === id && now < (this.#open.expiresAt ?? 0);
  }

  match(session: ClaudeSession, file: LiveAsk, answer: SxPermission, now: number): QuestionShape[] | null {
    const wait = this.#wait;
    if (!wait || !this.current(answer.requestId, now) || !waiting(session) || session.statusUpdatedAt !== wait.stamp ||
        session.waitingFor !== wait.reason || file.pid !== session.pid || file.session !== session.sessionId ||
        file.since !== wait.since || file.at < wait.stamp || file.at > now || now - file.at >= FRESH_MS ||
        file.asks.length !== 1) return null;
    const request = details(file.asks[0], session.cwd);
    if (!request?.exact || request.id !== answer.requestId || request.exact.argsDigest !== answer.argsDigest ||
        signature(request) !== wait.signature) return null;
    return request.questions ?? null;
  }

  end(): TurnEvent[] {
    const open = this.#open;
    this.#open = this.#shown = undefined;
    if (!open) return [];
    const { turnId, displayId } = open;
    const events: TurnEvent[] = [];
    if (open.shown) events.push(screenedEvent(turnId, 'status',
      { status: 'approval_resolved', metadata: { displayId, outcome: 'cancelled' } }));
    if (open.own) events.push(screenedEvent(turnId, 'done', { finishReason: 'stop' }));
    return events;
  }

  before(events: TurnEvent[]): TurnEvent[] {
    if (!this.#open) return events;
    const i = events.findIndex(e => e.kind === 'done' || (e.kind === 'status' &&
      ['user_message', 'started', 'gap'].includes(e.data.status)));
    if (i < 0) return events;
    if (this.#wait) this.#wait.separate = true;
    return [...events.slice(0, i), ...this.end(), ...events.slice(i)];
  }

  next(turn: string | null, now: number, encodable: (event: TurnEvent) => boolean): TurnEvent | null {
    if (!this.#wait || !this.#offer || this.#open?.shown || !this.fresh(now)) return null;
    const displayId = this.#open?.displayId ?? `ask:${this.#wait.stamp}:${++serial}`;
    const own = this.#open || !turn || this.#wait.separate;
    if (own && !this.#open) return screenedEvent(displayId, 'status', { status: 'started', metadata: {} });
    const card = (content: Details): TurnEvent => screenedEvent(own ? displayId : turn!, 'status',
      { status: 'approval_required', metadata: { displayId, toolCallId: displayId, ...content, expiresAt: now + MONTH } });
    const exact = this.#offer.exact && card(this.#offer.exact);
    return exact && encodable(exact) ? exact : card(this.#offer.content);
  }

  delivered(event: TurnEvent) {
    if (event.kind !== 'status') return;
    this.volatile = true;
    this.#shown = this.#description();
    const { turnId, data } = event;
    if (data.status === 'started') this.#open = { turnId, displayId: turnId, own: true, shown: false };
    if (data.status === 'approval_required') {
      this.#wait!.shown = true;
      const { displayId, requestId, expiresAt } = data.metadata;
      this.#open = { turnId, displayId, requestId, expiresAt, own: !!this.#open, shown: true };
    }
  }
}
