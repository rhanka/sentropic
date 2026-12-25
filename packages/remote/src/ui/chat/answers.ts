import type { MessageKey } from '../i18n/messages.ts';
import type { Reach } from './commands.ts';
import type { Message, Permission } from './model.ts';
import { sessionPath } from './reader.ts';
import type { Fields } from './reader.ts';

/** After this long without a receipt, nobody knows what became of the answer. */
export const RECEIPT_MS = 30_000;
/** Nothing left, and the same card can be tapped again. After any other refusal the answer is given in the terminal. */
const BACK = new Map<unknown, readonly MessageKey[]>([
  ['not-controller', ['chat.answer.unsent', 'refused.not-controller']],
  ['reacquire-control', ['chat.answer.unsent', 'chat.reacquire']], ['not-ready', ['chat.answer.unsent']],
]);
/** The site has no such way, or cannot read what came: it passed nothing on, also when it does not say why. */
const NO_WAY: readonly number[] = [400, 404];
type Step = 'asking' | 'sending' | 'pending' | 'stale' | 'applied' | 'refused' | 'uncertain' | 'unsent';
const SAID: Readonly<Record<Step, MessageKey>> = {
  asking: 'chat.answer.asking', sending: 'chat.answer.sending', pending: 'chat.answer.pending',
  stale: 'chat.answer.stale', applied: 'chat.answer.applied', refused: 'chat.answer.refused',
  uncertain: 'chat.answer.uncertain', unsent: 'chat.answer.unsent',
};
type Card = NonNullable<Permission['card']>;
/** One tap on one card. What was on screen at that moment does not change any more. */
interface Answer {
  readonly request: Permission; readonly revision: unknown; readonly card: Card; readonly value: string;
  step: Step; said: readonly MessageKey[];
  post?: AbortController; deadline?: ReturnType<typeof setTimeout>;
}
interface Context {
  /** The requests that wait for an answer now, on a screen where the person sees them. */
  readonly requests: readonly Permission[];
  readonly revision: unknown;
}
/** What became of the answer to a request. */
export interface Given {
  readonly value: string; readonly said: readonly MessageKey[];
  readonly step: Step;
}

/** `allow-once` and `deny` are the words of the site. Any other value is the place of one option of the question. */
const decisionOf = (value: string) => value === 'allow-once' || value === 'deny' ? { decision: value }
  : { decision: 'allow-once', answers: [{ options: [Number(value)] }] };
/** The answers given on the cards of the conversation: each one leaves once, for the card that was tapped, or never. */
export function answers(sid: string, fetcher: typeof fetch, terminal: Pick<Reach, 'snapshot' | 'withControl'>, context: () => Context, changed: () => void) {
  const cards = new Map<string, Answer>();
  const matches = (card: Card) => {
    const answer = cards.get(card.approvalId);
    return answer?.card.argsDigest === card.argsDigest ? answer : undefined;
  };

  function turn(answer: Answer, step: Step, said: readonly MessageKey[] = [SAID[step]]) {
    answer.step = step;
    answer.said = said;
    if (step !== 'sending' && step !== 'pending') clearTimeout(answer.deadline);
  }
  /** What is known for sure stays. Only an answer on its way, or without a proof, can still change. */
  const changes = ({ step }: Answer) => step === 'sending' || step === 'pending' || step === 'uncertain';

  function reconcile({ state, approvalId, disposition }: Fields) {
    if (state !== undefined && state !== 'delivery') return;
    const answer = typeof approvalId === 'string' && cards.get(approvalId);
    if (!answer || !changes(answer)) return;
    if (disposition === 'applied' || disposition === 'refused' || disposition === 'uncertain') turn(answer, disposition);
  }

  async function post(answer: Answer, view: string, epoch: number | undefined, revision: unknown) {
    const { approvalId, argsDigest } = answer.card;
    const { signal } = answer.post = new AbortController();
    turn(answer, 'sending');
    // The deadline ends the HTTP wait. A later stream receipt still counts.
    answer.deadline = setTimeout(() => { turn(answer, 'uncertain'); answer.post!.abort(); changed(); }, RECEIPT_MS);
    let reply: { readonly ok: boolean; readonly said: Fields } | undefined;
    let status = 0;
    try {
      const response = await fetcher(sessionPath(sid) + '/answers', {
        method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
        body: JSON.stringify({ approvalId, argsDigest, ...decisionOf(answer.value) }),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': epoch + ':' + crypto.randomUUID(),
          'X-Remote-View': view, 'X-Remote-Epoch': String(epoch), 'X-Remote-Revision': String(revision) },
      });
      status = response.status;
      reply = { ok: response.ok, said: Object(await response.json()) };
    } catch { /* nobody knows whether it arrived */ }
    if (!changes(answer) || cards.get(approvalId) !== answer) return;
    if (reply?.ok && reply.said.approvalId === approvalId) {
      const { disposition } = reply.said;
      if (disposition === 'applied' || disposition === 'refused') turn(answer, disposition);
      else if (answer.step !== 'uncertain') turn(answer, status === 202 && disposition === 'pending' ? 'pending' : 'uncertain');
    } else if (answer.step !== 'uncertain') {
      const reason = reply?.said.reason;
      if (status === 503 && reason === 'unavailable') turn(answer, 'unsent', ['chat.answer.retry']);
      else if ((status === 403 && reason === 'not-controller') ||
          (status === 409 && reason !== 'not-controller' && BACK.has(reason))) turn(answer, 'unsent', BACK.get(reason));
      else if (status === 409 && (reason === 'already-claimed' || reason === 'stale-request')) turn(answer, 'stale');
      else turn(answer, NO_WAY.includes(status) || (status >= 400 && typeof reason === 'string') ? 'refused' : 'uncertain');
    }
    changed();
  }

  /** Control is there. It can have taken a while: only a card that is still on screen is answered. */
  function leave(answer: Answer) {
    if (answer.step !== 'asking') return;
    const { requests, revision } = context();
    const { view, epoch } = terminal.snapshot();
    if (view && epoch !== undefined && revision === answer.revision && requests.some(({ card }) => card === answer.card)) void post(answer, view, epoch, revision);
    // Nothing was attempted: no send is spoken of.
    else turn(answer, 'unsent', []);
    changed();
  }

  return {
    reconcile,
    // Receipts carry only the handle. A conflicting request must stay in the terminal.
    compatible({ card }: Permission) {
      return !!card && (!cards.has(card.approvalId) || !!matches(card));
    },
    /** One tap. Everything after it speaks of this card, also when another one takes its place on screen. */
    choose(request: Permission, value: string) {
      const { card } = request;
      const { requests, revision } = context();
      if (!card || !requests.some(item => item.card === card) || (cards.get(card.approvalId)?.step ?? 'unsent') !== 'unsent') return;
      const answer: Answer = { request, revision, card, value, step: 'asking', said: [SAID.asking] };
      cards.set(card.approvalId, answer);
      terminal.withControl(() => leave(answer), () => {
        if (answer.step !== 'asking') return;
        turn(answer, 'unsent', terminal.snapshot().catchingUp ? ['chat.late'] : []);
        changed();
      });
      changed();
    },
    keep(waiting: readonly Permission[]) {
      const { revision } = context();
      let cancelled = false;
      for (const answer of cards.values()) {
        if (answer.step === 'asking' && (!waiting.some(item => item.card === answer.card) || answer.revision !== revision)) {
          turn(answer, 'unsent', []);
          cancelled = true;
        }
      }
      return cancelled;
    },
    cut() {
      for (const answer of cards.values()) {
        if (answer.step === 'asking') turn(answer, 'unsent', []);
        else if (changes(answer)) turn(answer, 'uncertain');
      }
    },
    /** Replayed history may omit the key. Keep a separate status, never match by wording. */
    detached(messages: readonly Message[]) {
      const missing = new Map(cards);
      for (const { blocks } of messages) for (const block of blocks) {
        if (block.type === 'permission' && block.card && matches(block.card)) missing.delete(block.card.approvalId);
      }
      return [...missing.values()].filter(({ said }) => said.length).map(({ request }) => request);
    },
    of({ card }: Permission): Given | undefined {
      const answer = card && matches(card);
      if (!answer) return undefined;
      const { value, step, said } = answer;
      return { value, step, said };
    },
    dispose() {
      for (const answer of cards.values()) { clearTimeout(answer.deadline); answer.post?.abort(); }
      cards.clear();
    },
  };
}
export type Answers = ReturnType<typeof answers>;
