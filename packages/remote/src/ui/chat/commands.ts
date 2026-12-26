import type { openTerminal } from '../terminal/view.ts';
import type { Draft } from './drafts.ts';
import type { Message } from './model.ts';
import { sessionPath } from './reader.ts';
import type { FeedState, Fields } from './reader.ts';

const qualified = 'installed-qualified';
/** An answer that goes on this long after its stop, and says nothing: the stop is not confirmed. */
export const STOP_MS = 10_000;

export type Reach = Pick<ReturnType<typeof openTerminal>, 'snapshot' | 'withControl' | 'submit' | 'interrupt' | 'doubt'>;
interface Context {
  readonly agent: string;
  readonly state: FeedState;
  /** What the workstation said that this session accepts. */
  readonly capabilities: Fields | undefined;
  /** The permissions that wait for an answer. */
  readonly requests: number;
  /** The session waits for the person in its terminal: a return would answer in their place. */
  readonly waiting: boolean;
  /** The turn that goes on. */
  readonly turn: Message | undefined;
}

/** What the person writes, sends and stops in the conversation. */
export function commands(sid: string, fetcher: typeof fetch, terminal: Reach, draft: Draft, context: () => Context, changed: () => void, follow: () => void) {
  let request: AbortController | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  /** What was sent and has no answer yet. `key`: it left by the route of the messages. */
  let current: { readonly key?: string; readonly content: string } | undefined;
  let halt: { readonly turn: string; silent?: string; timer?: ReturnType<typeof setTimeout> } | undefined;
  let fencedEpoch: number | undefined;
  let outcome = '';

  // Only a confirmed Claude session can type without the adapter readiness check.
  const needsTypedReadiness = ({ agent }: Context) => agent !== 'Claude';
  const ready = (caps: Fields | undefined) => caps?.readyForInput === true && Number.isSafeInteger(caps.revision);

  /** The program takes this text by itself. Any other text is typed in its terminal, as from a keyboard. */
  const direct = (now: Context) => now.agent === 'Claude' && now.capabilities?.literalInput === qualified && !/[\t\n]/.test(draft.text);

  /** The turn that keeps the button for its stop. One that was stopped and says nothing more leaves it. */
  function running(): Message | undefined {
    const { turn } = context();
    return turn && !(halt?.turn === turn.key && halt.silent === turn.version) ? turn : undefined;
  }
  const stoppable = () => context().agent === 'Claude' && context().capabilities?.reason !== 'history-only' && running() !== undefined;

  /** What keeps a text here, whoever has control. */
  function blocked(): string {
    const now = context();
    const { state, capabilities: caps, requests, waiting } = now;
    const { mapped, view, unsure, catchingUp } = terminal.snapshot();
    if (state === 'offline') return 'cut';
    if (state === 'connecting' || !mapped) return 'connecting';
    if (state !== 'live' || !view || caps?.reason === 'history-only') return 'unavailable';
    if (current) return outcome;
    // A text of this field has its own sentence for it.
    if (unsure) return outcome === 'unconfirmed' ? outcome : 'unsure';
    if (requests) return 'approval';
    if (waiting) return 'waiting';
    if (running()) return 'working';
    if (catchingUp) return 'late';
    if (!direct(now) && !needsTypedReadiness(now)) return '';
    return ready(caps) ? '' : 'busy';
  }

  function finish(value: string) {
    if (!current) return;
    clearTimeout(deadline);
    request?.abort();
    request = undefined;
    outcome = value;
    // Only what left goes: a text written meanwhile stays, and so does one that did not arrive.
    if (value === 'applied' && draft.text.startsWith(current.content)) draft.text = draft.text.slice(current.content.length);
    if (value !== 'uncertain') current = undefined;
    else terminal.doubt();
    changed();
  }

  async function post(path: string, body: Fields) {
    const { epoch, view } = terminal.snapshot();
    const key = epoch + ':' + crypto.randomUUID();
    current = { key, content: draft.text };
    outcome = 'pending';
    const operation = request = new AbortController();
    deadline = setTimeout(() => finish('uncertain'), 30000);
    changed();
    try {
      const response = await fetcher(path, {
        method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        cache: 'no-store', signal: operation.signal, body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key,
          'X-Remote-View': view!, 'X-Remote-Epoch': String(epoch),
          'X-Remote-Revision': String(context().capabilities!.revision) },
      });
      if (request !== operation) return;
      if (response.status === 413) return finish('oversize');
      if ([400, 401, 403, 409, 503].includes(response.status)) return finish('refused');
      if (!response.ok) return finish('uncertain');
      const receipt = await response.json();
      if (request === operation) reconcile(receipt);
    } catch { if (request === operation) finish('uncertain'); }
  }
  function reconcile(data: Fields) {
    // Only a receipt correlated with this write's own key proves delivery.
    if (!current?.key || data.inputId !== current.key) return;
    if (data.state === 'user_message') finish('applied');
    else if (['applied', 'refused', 'uncertain'].includes(String(data.disposition))) finish(String(data.disposition));
  }

  function leave(lines: object | undefined, content: string, atTap: Context) {
    // Control can take a while: what was true at the tap is read again. A text that is typed there was for the lines of then.
    const now = context();
    const literal = direct(now);
    const stillReady = needsTypedReadiness(atTap) ? () => {
      const next = context();
      return next.state === 'live' && next.agent === atTap.agent &&
        next.capabilities?.revision === atTap.capabilities?.revision && ready(next.capabilities) &&
        !next.requests && !next.waiting && !next.turn && terminal.snapshot().lines === lines;
    } : undefined;
    if (blocked() || now.agent !== atTap.agent || content !== draft.text ||
      (!literal && terminal.snapshot().lines !== lines) || (stillReady && !stillReady())) {
      outcome = 'kept';
      changed();
      return;
    }
    // Who writes reads the answer.
    follow();
    if (literal) {
      void post(sessionPath(sid) + '/messages', { content, clientCapabilities: { serverToolApproval: true } });
      return;
    }
    current = { content };
    outcome = 'pending';
    const left = terminal.submit(content, (result) => finish(result === 'sent' ? 'applied' : result === 'refused' ? 'kept' : 'unconfirmed'), stillReady);
    if (!left) finish('kept');
    changed();
  }

  // A gesture whose control did not come. The view tells it once, by this same function.
  const kept = () => { outcome = 'kept'; changed(); };
  const late = () => { outcome = 'unstopped'; changed(); };
  /** The stop never left: the terminal catches up, or control did not come for it. */
  const unsent = () => { outcome = terminal.snapshot().catchingUp ? 'stopLate' : 'stopUnsent'; changed(); };

  function forgetHalt() {
    clearTimeout(halt?.timer);
    halt = undefined;
  }

  return {
    blocked, reconcile,
    fenceRevision() {
      fencedEpoch = terminal.snapshot().epoch;
      if (current?.key) finish('uncertain');
    },
    get outcome() { return outcome; },
    get draft() { return draft.text; },
    /** What a tap does now: it can take control first. */
    get reach() { return terminal.snapshot().send; },
    get running() { return running() !== undefined; },
    get stoppable() { return stoppable(); },
    /** The stop left, and the answer has not ended yet. */
    get stopping() { return halt !== undefined && halt.silent === undefined && context().turn?.key === halt.turn; },
    edit(value: string) {
      if (current && outcome === 'uncertain') return;
      draft.text = value;
      if (!current) outcome = '';
    },
    send(message: string) {
      if (blocked() || message !== draft.text || !message.trim()) { changed(); return; }
      if (new TextEncoder().encode(message).length > 8192 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(message)) {
        outcome = 'invalid';
        changed();
        return;
      }
      outcome = '';
      const now = context();
      const { lines } = terminal.snapshot();
      terminal.withControl(() => leave(lines, message, now), kept, direct(now) || needsTypedReadiness(now) ? fencedEpoch : undefined);
      changed();
    },
    /** Stops the answer that goes on, and leaves the draft alone. */
    stop() {
      const turn = running();
      if (!turn || !stoppable() || this.stopping) return;
      forgetHalt();
      outcome = '';
      terminal.withControl(() => {
        // The answer can be over by now: this key would then act on something else.
        if (!stoppable() || running()?.key !== turn.key) { changed(); return; }
        const stop: typeof halt = halt = { turn: turn.key };
        const left = terminal.interrupt((result) => {
          if (halt !== stop) return;
          if (result !== 'sent') { forgetHalt(); (result === 'refused' ? unsent : late)(); return; }
          stop.timer = setTimeout(() => {
            if (context().turn?.key === stop.turn) { stop.silent = context().turn!.version; late(); }
          }, STOP_MS);
        });
        // With control, only a text that is still leaving keeps it here.
        if (!left) { forgetHalt(); outcome = 'stopBehind'; }
        changed();
      }, unsent);
      changed();
    },
    freeze() { if (current?.key && outcome === 'pending') finish('uncertain'); },
    /** The person has looked at the terminal: the field opens again, and its text is theirs to send or to erase. */
    thaw() {
      if (outcome !== 'uncertain' && outcome !== 'unconfirmed') return;
      current = undefined;
      outcome = '';
    },
    dispose() {
      clearTimeout(deadline);
      forgetHalt();
      request?.abort();
      request = current = undefined;
      outcome = '';
    },
  };
}
export type Commands = ReturnType<typeof commands>;
