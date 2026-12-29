import type { openTerminal } from '../terminal/view.ts';
import type { Draft } from './drafts.ts';
import type { Message } from './model.ts';
import { sessionPath } from './reader.ts';
import type { FeedState, Fields } from './reader.ts';

const qualified = 'installed-qualified';
/** An answer that goes on this long after its stop, and says nothing: the stop is not confirmed. */
export const STOP_MS = 10_000;

export type Reach = Pick<ReturnType<typeof openTerminal>, 'snapshot' | 'withControl' | 'submit' | 'interrupt' | 'doubt' | 'acquire'>;
/** What the workstation can say when it refuses a text before it types it. */
const REASONS = ['question-open', 'session-busy', 'state-unknown', 'text-not-plain', 'text-left'];
/** These tools read such a first sign as a command, and after such a last word the return takes the first line of a list. */
const SIGN = /^[/!@#$?]/;
// An e-mail address opens no list: its sign follows a letter.
const LIST = /(?:^|[^\p{L}\p{N}._+-])([@$]\S*)$/u;
const LINE_BYTES = 4092;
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
  /** Its workstation knows that this session waits for a text. Without its word, nothing says so. */
  readonly sends?: boolean;
  /** Whether its requests are answered here, when its workstation says it. */
  readonly answers?: boolean;
  /** Its tool takes one plain line and no stop from here. */
  readonly plain?: boolean;
  /** The last text of the person that the conversation shows. */
  readonly last?: { readonly key: string; readonly text: string };
  /** The sign of the session in the list. */
  readonly doing?: string;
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
  /** Why the workstation refused the last text. */
  let why = '';
  /** The text that was not confirmed is in the conversation, or it was cleared: nobody has to look at the terminal for it. */
  let seen = false;
  /** What was typed and is not confirmed, as it was in the field, and the last message before it. The draft can be another text by now. */
  let typed: { readonly content: string; readonly text: string; readonly after?: string } | undefined;

  /** A phone adds a line end after the last word: this one alone is not a line. */
  const line = (text = draft.text) => context().plain && !direct(text) ? text.replace(/\n$/, '') : text;
  /** What a tool of one line would take for something else than a message, and the words that show it. */
  function misread(content = draft.text): { key: string; sign?: string; word?: string } | undefined {
    if (!context().plain || direct(content)) return undefined;
    const text = line(content);
    if (text.includes('\n')) return { key: 'oneLine' };
    if (text.includes('\t')) return { key: 'noTab' };
    const sign = SIGN.exec(text.trim())?.[0];
    if (sign) return { key: 'firstSign', sign };
    const word = LIST.exec(text.trim())?.[1];
    return word === undefined ? undefined : { key: 'lastWord', word: word.length > 30 ? word.slice(0, 30) + '…' : word };
  }

  /** The program takes this text by itself. Any other text is typed in its terminal, as from a keyboard. */
  const direct = (text = draft.text) => context().state === 'live' && context().capabilities?.literalInput === qualified && !/[\t\n]/.test(text);

  /** The turn that keeps the button for its stop. One that was stopped and says nothing more leaves it. */
  function running(): Message | undefined {
    const { state, turn } = context();
    return turn && state !== 'unavailable' && !(halt?.turn === turn.key && halt.silent === turn.version) ? turn : undefined;
  }

  /** The conversation cannot be read, and its workstation says whether it takes a text all the same. */
  const unread = () => context().state === 'unavailable' && context().sends !== undefined && !terminal.snapshot().refused;
  /** Nobody sees here what this session asks: the list can know of a question before its workstation closes the field. */
  function closedFor({ sends, doing = '' }: Context): string {
    if (['waiting', 'blocked', 'stuck', 'stalled'].includes(doing)) return doing;
    if (['working', 'waiting_background'].includes(doing)) return 'busy';
    return sends ? '' : ['open', 'unknown'].includes(doing) ? 'unstated' : 'unsendable';
  }

  const doubt = () => !!context().plain && outcome === 'unconfirmed' && typed !== undefined;

  /** What keeps a text here, whoever has control. */
  function blocked(text = draft.text): string {
    if (away()) return away();
    if (current) return outcome;
    // A text of this field has its own sentence for it.
    if (doubt() || (terminal.snapshot().unsure && !seen)) return outcome === 'unconfirmed' ? outcome : 'unsure';
    return held(text);
  }
  function away(): string {
    const { state } = context();
    const { mapped, view } = terminal.snapshot();
    if (state === 'offline') return 'cut';
    if (state === 'connecting' || !mapped) return 'connecting';
    // Without a conversation to read, only the word of the workstation opens the field.
    return (state !== 'live' || !view) && !unread() ? 'unavailable' : '';
  }
  function held(text: string): string {
    const { capabilities: caps, requests, waiting, sends } = context();
    if (requests) return 'approval';
    if (waiting) return 'waiting';
    if (running()) return context().plain ? 'busy' : 'working';
    if (terminal.snapshot().catchingUp) return 'late';
    if (unread() || sends === false) return closedFor(context());
    if (!direct(text)) return misread(text)?.key ?? '';
    return caps!.readyForInput === true && Number.isSafeInteger(caps!.revision) ? '' : 'busy';
  }

  /** Only this text goes from the field: one that was written meanwhile stays. */
  function drop(content: string) {
    if (draft.text.startsWith(content)) draft.text = draft.text.slice(content.length);
  }
  /** The conversation shows what was typed, after what was there before it. */
  function echoed(): boolean {
    const { last } = context();
    return !!typed && !!last && last.key !== typed.after && last.text.trim() === typed.text.trim();
  }
  function arrived() {
    drop(typed!.content);
    typed = undefined;
    outcome = 'applied';
    seen = true;
  }

  function finish(value: string, reason = '') {
    if (!current) return;
    why = value === 'kept' && REASONS.includes(reason) ? reason : '';
    clearTimeout(deadline);
    request?.abort();
    request = undefined;
    outcome = value;
    // What did not arrive stays.
    if (value === 'applied') drop(current.content);
    if (value !== 'unconfirmed') typed = undefined;
    if (value !== 'uncertain') current = undefined;
    else terminal.doubt();
    changed();
  }

  async function post(path: string, content: string, body: Fields) {
    const { epoch, view } = terminal.snapshot();
    const key = epoch + ':' + crypto.randomUUID();
    current = { key, content };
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

  /** `again`: the text in doubt, whatever the field holds by now. What keeps it here leaves the doubt as it was. */
  function leave(lines: object | undefined, content: string, again = false) {
    if (again) outcome = '';
    // Control can take a while: what was true at the tap is read again. A text that is typed there was for the lines of then.
    if (blocked(content) || (!again && content !== draft.text) || (!direct(content) && terminal.snapshot().lines !== lines)) {
      outcome = again ? 'unconfirmed' : 'kept';
      if (again) terminal.doubt();
      changed();
      return;
    }
    seen = false;
    // Who writes reads the answer.
    follow();
    if (direct(content)) {
      void post(sessionPath(sid) + '/messages', content, { content, clientCapabilities: { serverToolApproval: true } });
      return;
    }
    current = { content };
    typed = { content, text: line(content), after: context().last?.key };
    outcome = 'pending';
    const left = terminal.submit(typed.text, (result, reason) => finish(result === 'sent' ? 'applied' : result === 'refused' ? 'kept' : 'unconfirmed', reason),
      // The workstation can close the field between a text and its return.
      () => context().sends !== false);
    if (!left) finish(again ? 'unconfirmed' : 'kept');
    if (!left && again) terminal.doubt();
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
    get unread() { return unread(); },
    /** Its workstation says what this session takes. */
    get says() { return context().sends !== undefined; },
    get why() { return outcome === 'kept' ? why : ''; },
    get misread() { return misread(); },
    /** A text of one line that may be in the session: the same one can leave again, or it goes from this field. */
    get doubt() { return doubt(); },
    /** The text in doubt, when the field holds another one. */
    get apart() { return doubt() && !draft.text.startsWith(typed!.content) ? typed!.text : ''; },
    /** The session takes the text in doubt now. */
    get retries() { return doubt() && !away() && !held(typed!.content); },
    /** The conversation shows the text that was not confirmed: it arrived, and it does not leave twice. */
    told() {
      if (doubt() && echoed()) arrived();
    },
    /** The next text opens the terminal again by itself. */
    get seen() {
      const { unsure, canAcquire } = terminal.snapshot();
      return seen && unsure && canAcquire;
    },
    retry() {
      if (!this.retries) return;
      const attempt = typed!;
      const { lines } = terminal.snapshot();
      // It leaves with the control that this tap asks for, or not at all.
      terminal.withControl(() => {
        if (typed === attempt && !echoed()) { leave(lines, attempt.content, true); return; }
        if (typed === attempt) arrived();
        changed();
      }, changed, undefined, true);
    },
    /** Only this field forgets it. What the session holds stays there. */
    clear() {
      if (!doubt()) return;
      drop(typed!.content);
      typed = undefined;
      seen = true;
      if (terminal.snapshot().unsure) terminal.acquire();
      outcome = 'cleared';
      changed();
    },
    /** No text leaves. A stop still does. */
    get shut() {
      const now = context();
      return (now.answers === false && now.requests > 0) || (unread() && !current && closedFor(now) !== '');
    },
    fenceRevision() {
      fencedEpoch = terminal.snapshot().epoch;
      if (current?.key) finish('uncertain');
    },
    get outcome() { return outcome; },
    get controlNotice() {
      return outcome === 'kept' || outcome === 'stopUnsent' ? terminal.snapshot().controlNotice : undefined;
    },
    get draft() { return draft.text; },
    /** What a tap does now: it can take control first. */
    get reach() { return terminal.snapshot().send; },
    get running() { return !context().plain && running() !== undefined; },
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
      const size = context().plain && !direct() ? new TextEncoder().encode(line()).length : 2;
      // One sign alone reads as a key.
      if (size < 2 || size > LINE_BYTES) {
        outcome = size < 2 ? 'short' : 'oversize';
        changed();
        return;
      }
      outcome = '';
      const { lines } = terminal.snapshot();
      terminal.withControl(() => leave(lines, message), kept, direct() ? fencedEpoch : undefined, seen);
      changed();
    },
    /** Stops the answer that goes on, and leaves the draft alone. */
    stop() {
      const turn = running();
      if (!turn || this.stopping || context().plain) return;
      forgetHalt();
      outcome = '';
      terminal.withControl(() => {
        // The answer can be over by now: this key would then act on something else.
        if (running()?.key !== turn.key) { changed(); return; }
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
      if (outcome !== 'uncertain' && outcome !== 'unconfirmed' && !seen) return;
      seen = false;
      if (outcome === 'cleared') return;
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
