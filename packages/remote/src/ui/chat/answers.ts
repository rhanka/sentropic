import type { MessageKey } from '../i18n/messages.ts';
import type { Reach } from './commands.ts';
import type { Permission } from './model.ts';
import { sessionPath } from './reader.ts';
import type { Fields } from './reader.ts';

/** After this long without a receipt, nobody knows what became of the answer. */
export const RECEIPT_MS = 30_000;
/** Nothing left, and the same card can be tapped again. After any other refusal the answer is given in the terminal. */
const BACK = new Map<unknown, readonly MessageKey[]>([
  ['not-controller', ['refused.not-controller']], ['reacquire-control', ['chat.reacquire']], ['not-ready', []],
]);
/** The site has no such way, or cannot read what came: it passed nothing on, also when it does not say why. */
const NO_WAY: readonly number[] = [400, 404];
type Step = 'asking' | 'sent' | 'applied' | 'refused' | 'uncertain' | 'unsent' | 'retry';
const SAID: Readonly<Record<Step, MessageKey>> = {
  asking: 'control.requesting', sent: 'chat.answer.sent', applied: 'chat.answer.applied', refused: 'chat.answer.refused',
  uncertain: 'chat.answer.uncertain', unsent: 'chat.answer.unsent', retry: 'chat.answer.retry',
};
const canAnswer = (step: Step) => step === 'unsent' || step === 'retry';
type Card = NonNullable<Permission['card']>;
/** One tap on one card. What was on screen at that moment does not change any more. */
interface Answer {
  readonly card: Card; readonly value: string;
  readonly source?: string;
  step: Step; why: readonly MessageKey[];
  post?: AbortController; deadline?: ReturnType<typeof setTimeout>;
  afterEpoch?: number;
}
interface Context {
  /** The requests that wait for an answer now, on a screen where the person sees them. */
  readonly requests: readonly Permission[];
  readonly revision: unknown;
}
/** What became of the answer to a request. */
export interface Given {
  readonly value: string; readonly said: readonly MessageKey[];
  /** `open`: another tap is allowed. `lost`: the reader should check the workstation. */
  readonly open: boolean; readonly lost: boolean;
  readonly refused?: { readonly request: string };
  readonly submitted?: { readonly request: string };
}

/** `allow-once` and `deny` are the words of the site. Any other value is the list of the answers to the questions, as the site takes it. */
const decisionOf = (value: string) => value === 'allow-once' || value === 'deny' ? { decision: value }
  : { decision: 'allow-once', answers: JSON.parse(value) };
const isHere = ({ approvalId, argsDigest }: Card, requests: readonly Permission[]) =>
  requests.some(({ card }) => card?.approvalId === approvalId && card.argsDigest === argsDigest);

/** Answer state shared by the cards and the session status. */
export function sessionAnswers(sid: string, fetcher: typeof fetch, terminal: Pick<Reach, 'snapshot' | 'withControl'>, context: () => Context, changed: () => void) {
  const cards = new Map<string, Answer>();

  function turn(answer: Answer, step: Step, why: readonly MessageKey[] = []) {
    answer.step = step;
    answer.why = why;
    if (step !== 'sent') clearTimeout(answer.deadline);
  }
  /** What is known for sure stays. Only an answer on its way, or without a proof, can still change. */
  const changes = ({ step }: Answer) => step === 'sent' || step === 'uncertain';

  function reconcile({ approvalId, disposition }: Fields) {
    const answer = cards.get(String(approvalId));
    if (!answer || !changes(answer)) return;
    if (disposition === 'applied' || disposition === 'refused' || disposition === 'uncertain') turn(answer, disposition);
  }

  async function post(answer: Answer, view: string, epoch: number | undefined, revision: unknown) {
    const { approvalId, argsDigest } = answer.card;
    const { signal } = answer.post = new AbortController();
    turn(answer, 'sent');
    // Aborting the wait cannot tell us whether the answer already left.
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
    if (signal.aborted) return;
    if (reply?.ok) reconcile(reply.said);
    else if (changes(answer)) {
      const reason = reply?.said.reason;
      if (reason === 'reacquire-control') answer.afterEpoch = epoch;
      if (status === 503 && reason === 'unavailable') turn(answer, 'retry');
      else if (BACK.has(reason)) turn(answer, 'unsent', BACK.get(reason));
      else turn(answer, typeof reason === 'string' || NO_WAY.includes(status) ? 'refused' : 'uncertain');
    }
    changed();
  }

  /** Control is there. It can have taken a while: only a card that is still on screen is answered. */
  function leave(answer: Answer) {
    if (answer.step !== 'asking') return;
    const { requests, revision } = context();
    const { view, epoch } = terminal.snapshot();
    if (view && isHere(answer.card, requests)) void post(answer, view, epoch, revision);
    else turn(answer, 'unsent');
    changed();
  }

  return {
    reconcile,
    /** One tap. Everything after it speaks of this card, also when another one takes its place on screen. */
    choose({ card, source }: Permission, value: string) {
      if (!card || !isHere(card, context().requests)) return;
      const before = cards.get(card.approvalId);
      if (before && !canAnswer(before.step)) return;
      const answer: Answer = { card, source, value, step: 'asking', why: [] };
      cards.set(card.approvalId, answer);
      terminal.withControl(() => leave(answer), () => {
        if (answer.step !== 'asking') return;
        turn(answer, 'unsent', terminal.snapshot().catchingUp ? ['chat.late'] : []);
        changed();
      }, before?.afterEpoch);
      changed();
    },
    /** A card that left before its answer did keeps it for good. */
    keep(waiting: readonly Permission[]) {
      for (const answer of cards.values()) if (answer.step === 'asking' && !isHere(answer.card, waiting)) turn(answer, 'unsent');
    },
    /** A reread can replace the whole turn. Keep unknown delivery separate from any new card. */
    detachedUnknown(shown: readonly Permission[]) {
      for (const answer of cards.values()) {
        if (answer.step === 'uncertain' && !isHere(answer.card, shown)) return true;
      }
      return false;
    },
    /** A submitted answer or a refusal remains readable when the same event is reread without its handle. */
    of({ card, source, tool }: Permission): Given | undefined {
      const answer = card ? cards.get(card.approvalId) : source && [...cards.values()].find(answer =>
        answer.source === source && (answer.step === 'refused' ||
          (tool === 'AskUserQuestion' && (answer.step === 'sent' || answer.step === 'applied'))));
      if (!answer) return undefined;
      const { value, step, why } = answer;
      return { value, said: [SAID[step], ...why], open: canAnswer(step), lost: step === 'refused' || step === 'uncertain',
        ...(step === 'sent' || step === 'applied' ? { submitted: { request: answer.card.request } } : {}),
        ...(step === 'refused' ? { refused: { request: answer.card.request } } : {}) };
    },
    dispose() {
      for (const answer of cards.values()) { clearTimeout(answer.deadline); answer.post?.abort(); }
      cards.clear();
    },
  };
}

export type Answers = Omit<ReturnType<typeof sessionAnswers>, 'detachedUnknown'>;
/** The answers given on the cards of the conversation. */
export function answers(sid: string, fetcher: typeof fetch, terminal: Pick<Reach, 'snapshot' | 'withControl'>,
  context: () => Context, changed: () => void): Answers {
  const { detachedUnknown: _, ...cards } = sessionAnswers(sid, fetcher, terminal, context, changed);
  return cards;
}
