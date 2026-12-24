import type { openTerminal } from '../terminal/view.ts';
import type { Message } from './model.ts';
import { sessionPath } from './reader.ts';
import type { FeedState, Fields } from './reader.ts';

const qualified = 'installed-qualified';

export type Reach = Pick<ReturnType<typeof openTerminal>, 'snapshot' | 'withControl' | 'submit'>;
interface Context {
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

/** What the person writes and sends in the conversation. */
export function commands(sid: string, fetcher: typeof fetch, terminal: Reach, context: () => Context, changed: () => void) {
  let request: AbortController | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  /** What was sent and has no answer yet. `key`: it left by the route of the messages. */
  let current: { readonly key?: string; readonly content: string } | undefined;
  let fencedEpoch: number | undefined;
  let outcome = '';
  let draft = '';

  /** The program takes this text by itself. Any other text is typed in its terminal, as from a keyboard. */
  const direct = () => context().capabilities?.literalInput === qualified && !/[\t\n]/.test(draft);

  /** What keeps a text here, whoever has control. */
  function blocked(): string {
    const { state, capabilities: caps, requests, waiting, turn } = context();
    const { mapped, view, epoch } = terminal.snapshot();
    if (state === 'offline') return 'cut';
    if (state === 'connecting' || !mapped) return 'connecting';
    if (state !== 'live' || !view) return 'unavailable';
    if (current) return outcome;
    if (requests) return 'approval';
    if (waiting) return 'waiting';
    if (turn) return 'working';
    if (!direct()) return '';
    if (epoch !== undefined && epoch === fencedEpoch) return 'reacquire';
    return caps!.readyForInput === true && Number.isSafeInteger(caps!.revision) ? '' : 'busy';
  }

  function finish(value: string) {
    if (!current) return;
    clearTimeout(deadline);
    request?.abort();
    request = undefined;
    outcome = value;
    // Only what left goes: a text written meanwhile stays, and so does one that did not arrive.
    if (value === 'applied' && draft.startsWith(current.content)) draft = draft.slice(current.content.length);
    if (value !== 'uncertain') current = undefined;
    changed();
  }

  async function post(path: string, body: Fields) {
    const { epoch, view } = terminal.snapshot();
    const key = epoch + ':' + crypto.randomUUID();
    current = { key, content: draft };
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

  function leave() {
    // Control can take a while: what was true at the tap is read again.
    if (blocked() || !draft.trim()) { changed(); return; }
    if (direct()) {
      void post(sessionPath(sid) + '/messages', { content: draft, clientCapabilities: { serverToolApproval: true } });
      return;
    }
    current = { content: draft };
    outcome = 'pending';
    const left = terminal.submit(draft, (result) => finish(result === 'sent' ? 'applied' : result === 'refused' ? 'kept' : 'unconfirmed'));
    if (!left) finish('kept');
    changed();
  }


  return {
    blocked, reconcile,
    fenceRevision() {
      fencedEpoch = terminal.snapshot().epoch;
      if (current?.key) finish('uncertain');
    },
    get outcome() { return outcome; },
    get draft() { return draft; },
    /** What a tap does now: it can take control first. */
    get reach() { return terminal.snapshot().send; },
    edit(value: string) {
      if (current && outcome === 'uncertain') return;
      draft = value;
      if (!current) outcome = '';
    },
    send(message: string) {
      if (blocked() || message !== draft || !message.trim()) { changed(); return; }
      if (new TextEncoder().encode(message).length > 8192 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(message)) {
        outcome = 'invalid';
        changed();
        return;
      }
      outcome = '';
      terminal.withControl(leave, () => { outcome = 'kept'; changed(); });
      changed();
    },
    freeze() { if (current?.key && outcome === 'pending') finish('uncertain'); },
    dispose() {
      clearTimeout(deadline);
      request?.abort();
      request = current = undefined;
      draft = outcome = '';
    },
  };
}
export type Commands = ReturnType<typeof commands>;
