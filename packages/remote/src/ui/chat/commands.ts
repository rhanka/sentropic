import type { openTerminal } from '../terminal/view.ts';
import { withinKeptTime, type Draft } from './drafts.ts';
import type { Delivery, DeliveryStatus } from './delivery.ts';
import type { Message } from './model.ts';
import { sessionPath } from './reader.ts';
import type { FeedState, Fields } from './reader.ts';
import { FILE_TEXT_BYTES, fileReason, finalRefusal, prepareFile, uploadFile, type FileOffer } from './files.ts';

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
/** How long a text waits for the word of the site. */
const WAIT_MS = 30_000;
interface Context {
  readonly state: FeedState;
  /** What the workstation said that this session accepts. */
  readonly capabilities: Fields | undefined;
  readonly files?: FileOffer;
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
  /** The reading of the conversation that goes on. */
  readonly place?: object;
  readonly lastMessage?: string;
  readonly empty?: boolean;
  /** The sign of the session in the list. */
  readonly doing?: string;
}

interface PendingSend {
  readonly key?: string;
  readonly content: string;
  readonly place?: object;
  readonly retryOf?: Delivery;
  attached?: true;
  returned?: true;
  echo?: string;
  prefixChanged?: boolean;
}

/** What the person writes, sends and stops in the conversation. */
export function commands(sid: string, fetcher: typeof fetch, terminal: Reach, draft: Draft, context: () => Context, changed: () => void, follow: () => void) {
  let request: AbortController | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  /** What was sent and has no answer yet. `key`: it left by the route of the messages. */
  let current: PendingSend | undefined;
  let halt: { readonly turn: string; silent?: string; timer?: ReturnType<typeof setTimeout> } | undefined;
  let fencedEpoch: number | undefined;
  let outcome = '';
  let preparing = false;
  let disposed = false;
  const deliveries = draft.deliveries ??= [];
  let lastId = deliveries.at(-1)?.id ?? 0;
  let delivery = draft.sent?.doubt ? deliveries.filter(entry => entry.status === 'unconfirmed' && entry.content === draft.text).at(-1) : undefined;
  const hasFiles = () => !!draft.files?.length;
  const fileLabels = () => draft.files?.map(({ id, fileName, previewUrl, kept }) =>
    ({ id, fileName: kept?.name ?? fileName, previewUrl }));

  function record(status: DeliveryStatus) {
    delivery = { id: ++lastId, content: draft.text, after: context().lastMessage, status, files: fileLabels() };
    deliveries.push(delivery);
    follow();
  }

  function report(status: DeliveryStatus, reason = '') {
    if (!delivery) return;
    Object.assign(delivery, { status, reason, unread: unread(), doubt: doubt(),
      notice: status === 'kept' ? terminal.snapshot().controlNotice : undefined });
  }
  /** Why the workstation refused the last text. */
  let why = '';
  /** The text that was not confirmed is in the conversation, or it was cleared: nobody has to look at the terminal for it. */
  let seen = false;
  /** The tap whose text still waits. Without it, control that comes sends nothing. */
  let tap: object | undefined;

  /** A phone adds a line end after the last word: this one alone is not a line. */
  const line = () => context().plain && !direct() ? draft.text.replace(/\n$/, '') : draft.text;
  /** What a tool of one line would take for something else than a message, and the words that show it. */
  function misread(): { key: string; sign?: string; word?: string } | undefined {
    if (!context().plain || direct()) return undefined;
    const text = line();
    if (text.includes('\n')) return { key: 'oneLine' };
    if (text.includes('\t')) return { key: 'noTab' };
    const sign = SIGN.exec(text.trim())?.[0];
    if (sign) return { key: 'firstSign', sign };
    const word = LIST.exec(text.trim())?.[1];
    return word === undefined || hasFiles() ? undefined : { key: 'lastWord', word: word.length > 30 ? word.slice(0, 30) + '…' : word };
  }

  /** The program takes this text by itself. Any other text is typed in its terminal, as from a keyboard. */
  const direct = () => !hasFiles() && context().state === 'live' && context().capabilities?.literalInput === qualified && !/[\t\n]/.test(draft.text);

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

  /** Its workstation says what this session takes, and Claude is not read here: one text at a time, until its end is known. */
  const single = () => hasFiles() || ((!!context().plain || context().sends !== undefined) && !direct());
  const doubt = () => draft.sent?.doubt === true && !current;

  /** What keeps a text here, whoever has control. */
  function blocked(): string {
    if (away()) return away();
    if (preparing) return 'files.preparing';
    if (current) return outcome;
    // A text of this field has its own sentence for it.
    if (doubt()) return 'unconfirmed';
    if (terminal.snapshot().unsure && !seen) return outcome === 'unconfirmed' ? outcome : 'unsure';
    if (hasFiles() && !context().files) return 'why.file-type';
    return held();
  }
  function away(): string {
    const { state } = context();
    const { mapped, view } = terminal.snapshot();
    if (state === 'offline') return 'cut';
    if (state === 'connecting' || !mapped) return 'connecting';
    // Without a conversation to read, only the word of the workstation opens the field.
    return (state !== 'live' || !view) && !unread() ? 'unavailable' : '';
  }
  /** What keeps the text out of the session now, whether it is on its way there or not. */
  function held(): string {
    if (away()) return away();
    const { capabilities: caps, requests, waiting, sends } = context();
    if (requests) return 'approval';
    if (waiting) return 'waiting';
    if (running()) return context().plain ? 'busy' : 'working';
    if (terminal.snapshot().catchingUp) return 'late';
    // The list can know of it before the conversation does.
    if (unread() || sends === false || context().plain) {
      const closed = closedFor({ ...context(), sends: sends !== false });
      if (closed) return closed;
    }
    if (!direct()) return misread()?.key ?? '';
    return caps!.readyForInput === true && Number.isSafeInteger(caps!.revision) ? '' : 'busy';
  }

  /** The field is free again. */
  function release(value: string) {
    clearTimeout(deadline);
    tap = draft.sent = undefined;
    outcome = value;
    if (value === 'applied') draft.unsure = undefined;
  }
  /** What became of the text that the field holds alone. */
  function end(value: string) {
    const sent = draft.sent!;
    if (value === 'applied' || (sent.shown && (sent.doubt || value !== 'kept'))) {
      draft.text = '';
      draft.files = draft.fileError = undefined;
      seen = value !== 'applied' || !current;
      release('applied');
      return;
    }
    // A first text that did not arrive is a draft again. A retry that did not leaves the doubt of before.
    if (value === 'kept' && !sent.doubt) { release(value); return; }
    if (value === 'kept') sent.place = current!.place;
    sent.why = value === 'kept' ? why : '';
    sent.doubt = true;
    tap = undefined;
    outcome = '';
  }
  /** Without an answer for this long, the person has the field or its two buttons back. */
  function wait() {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      if (!current) { kept(); return; }
      terminal.doubt();
      if (current?.attached) finish('unconfirmed');
    }, WAIT_MS);
  }

  const markLeft = (text: string, afterKey?: string, wasEmpty?: boolean) =>
    withinKeptTime((signal) => draft.kept?.markLeft(text, afterKey, wasEmpty, signal), 500);

  function finish(value: DeliveryStatus, reason = '') {
    if (!current) return;
    const { retryOf, echo } = current;
    if (value === 'applied' && echo && delivery) delivery.echo = echo;
    why = value === 'kept' && (REASONS.includes(reason) || fileReason(reason)) ? reason : '';
    if (reason === 'file-gone') for (const item of draft.files ?? []) item.kept = undefined;
    clearTimeout(deadline);
    request?.abort();
    request = undefined;
    outcome = value;
    const alone = draft.sent;
    if (alone) end(value);
    // Only what left goes: a text written meanwhile stays, and so does one that did not arrive.
    else if (value === 'applied') {
      if (!current.prefixChanged && draft.text.startsWith(current.content)) draft.text = draft.text.slice(current.content.length);
      draft.unsure = undefined;
    }
    if (value !== 'uncertain' || alone) current = undefined;
    if (value === 'kept' && retryOf && doubt()) {
      report('kept', why);
      delivery = retryOf;
    }
    report(outcome === 'applied' ? 'applied' : doubt() ? 'unconfirmed' : value, why);
    if (value === 'uncertain') terminal.doubt();
    if (outcome === 'applied') {
      draft.restoredLeft = draft.restoredDraft = undefined;
      draft.kept?.settled('applied', draft.text);
    } else if ((value === 'refused' || value === 'oversize' || value === 'kept') && !doubt()) {
      draft.restoredLeft = undefined;
      draft.kept?.settled('refused', draft.text);
    }
    changed();
  }

  async function post(path: string, body: Fields, afterKey?: string, wasEmpty?: boolean) {
    const { epoch, view } = terminal.snapshot();
    const key = epoch + ':' + crypto.randomUUID();
    const attempt: PendingSend = current = { key, content: draft.text };
    if (delivery) delivery.inputId = key;
    outcome = 'pending';
    clearTimeout(deadline);
    const operation = request = new AbortController();
    changed();
    const mark = markLeft(attempt.content, afterKey, wasEmpty);
    if (mark) {
      await mark;
      if (disposed || request !== operation || current !== attempt) return;
    }
    deadline = setTimeout(() => finish('uncertain'), WAIT_MS);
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
    if (typeof data.inputId !== 'string') return;
    const disposition = data.state === 'user_message' ? 'applied' : data.disposition;
    if (disposition !== 'applied' && disposition !== 'refused' && disposition !== 'uncertain') return;
    if (current?.key === data.inputId) finish(disposition);
    else if (disposition !== 'uncertain') {
      const earlier = deliveries.find(entry => entry.inputId === data.inputId && entry.status === 'uncertain');
      if (earlier) {
        earlier.status = disposition;
        if (disposition === 'applied') {
          draft.restoredLeft = undefined;
          draft.kept?.settled('applied', draft.text === earlier.content ? '' : draft.text);
        } else if (disposition === 'refused') {
          draft.restoredLeft = undefined;
          draft.kept?.settled('refused', draft.text);
        }
        changed();
      }
    }
  }

  async function leaveWithFiles(content: string, afterKey?: string, wasEmpty?: boolean) {
    const offer = context().files;
    const { epoch, view } = terminal.snapshot();
    if (!offer || !view || epoch === undefined) { kept(); return; }
    if (draft.sent?.doubt && draft.sent.fileEpoch !== epoch) { kept(); return; }
    const operation = request = new AbortController();
    const attempt: PendingSend = current = { content, attached: true, place: context().place };
    if (delivery) delivery.place = attempt.place;
    if (draft.sent) draft.sent.place = attempt.place;
    clearTimeout(deadline);
    outcome = 'pending';
    changed();
    const same = () => terminal.snapshot().view === view && terminal.snapshot().epoch === epoch;
    const ids: string[] = [];
    const names: string[] = [];
    for (const item of draft.files ?? []) {
      if (request !== operation) return;
      if (!same() || context().files !== offer) return finish('kept', 'file-cut');
      const receipt = await uploadFile(fetcher, sid, view, epoch, offer, item, operation.signal);
      if (request !== operation) return;
      if (typeof receipt === 'string') {
        if (finalRefusal(receipt)) draft.files = draft.files?.filter(file => file !== item);
        return finish('kept', receipt);
      }
      ids.push(receipt.file);
      names.push(receipt.name);
    }
    if (!same() || context().files !== offer || held()) return finish('kept', 'file-cut');
    const text = line();
    if (delivery) {
      delivery.files = fileLabels();
      delivery.expected = (text.trim() ? text + ' ' : '') + '(attached: ' + names.join(' ') + ' )';
    }
    if (draft.sent) draft.sent.fileEpoch = epoch;
    request = undefined;
    const mark = content.trim() ? markLeft(content, afterKey, wasEmpty) : undefined;
    if (mark) {
      await mark;
      if (disposed || current !== attempt) return;
      if (!same() || context().files !== offer || held()) return finish('kept', 'file-cut');
    }
    wait();
    const left = terminal.submit(text.trim() ? text : ' ', (result, reason) => {
      if (current !== attempt) return;
      if (result === 'sent') {
        if (attempt.echo) finish('applied');
        else attempt.returned = true;
      } else finish(result === 'refused' ? 'kept' : 'unconfirmed', reason);
    }, () => same() && !held(), ids);
    if (!left) finish('kept');
    changed();
  }

  function leave(lines: object | undefined, content: string) {
    const { sent } = draft;
    // Control can take a while: what was true at the tap is read again. A text that is typed there was for the lines of then.
    if (content !== draft.text || (sent ? held() : blocked()) || (!direct() && terminal.snapshot().lines !== lines)) { kept(); return; }
    seen = false;
    const { lastMessage: afterKey, empty: wasEmpty } = context();
    draft.restoredDraft = undefined;
    if (hasFiles()) {
      draft.restoredLeft = undefined;
      void leaveWithFiles(content, afterKey, wasEmpty);
      return;
    }
    if (direct()) {
      draft.restoredLeft = undefined;
      void post(sessionPath(sid) + '/messages', { content, clientCapabilities: { serverToolApproval: true } }, afterKey, wasEmpty);
      return;
    }
    const retryOf = sent?.doubt && delivery?.place ? delivery : undefined;
    if (retryOf) {
      report('unconfirmed', sent?.why);
      record('pending');
    }
    const attempt: PendingSend = current = { content, place: sent?.place, retryOf };
    if (delivery) delivery.place = context().place;
    if (sent) { sent.place = context().place; wait(); }
    outcome = 'pending';
    draft.restoredLeft = undefined;
    const dispatch = () => {
      if (disposed || current !== attempt) return;
      if (content !== draft.text || held() || terminal.snapshot().lines !== lines) { finish('kept'); return; }
      const left = terminal.submit(line(), (result, reason) => finish(result === 'sent' ? 'applied' : result === 'refused' ? 'kept' : 'unconfirmed', reason),
        // The session can close its field between a text and its return.
        sent && (() => !held()));
      if (!left) finish('kept');
      changed();
    };
    const mark = markLeft(content, afterKey, wasEmpty);
    if (mark) {
      changed();
      void mark.then(dispatch);
    } else {
      dispatch();
    }
  }
  /** How the text of the field leaves now. */
  const way = () => direct() ? 'message' : single() ? 'alone' : 'typed';
  /** One tap, one text: it leaves with the control that this tap asks for, or not at all. */
  function go(afterEpoch?: number, looked = seen) {
    const content = draft.text;
    const chosen = way();
    const mine = draft.sent && (tap = {});
    outcome = why = '';
    if (mine) wait();
    const { lines } = terminal.snapshot();
    terminal.withControl(() => {
      if (tap !== mine) changed();
      // Another way has its own rules: the person taps again.
      else if (way() !== chosen) kept('chat.reacquire');
      else leave(lines, content);
    }, kept, afterEpoch, looked);
    changed();
  }

  // A gesture whose control did not come. The view tells it once, by this same function.
  function kept(detail?: Delivery['notice']) {
    if (draft.sent?.doubt) { clearTimeout(deadline); tap = undefined; outcome = ''; }
    else if (draft.sent) release('kept');
    else if (outcome !== 'cleared') outcome = 'kept';
    report(doubt() ? 'unconfirmed' : 'kept', draft.sent?.why);
    if (delivery && detail) delivery.notice ??= detail;
    changed();
  }
  const late = () => { outcome = 'unstopped'; changed(); };
  /** The stop never left: the terminal catches up, or control did not come for it. */
  const unsent = () => { outcome = terminal.snapshot().catchingUp ? 'stopLate' : 'stopUnsent'; changed(); };

  function forgetHalt() {
    clearTimeout(halt?.timer);
    halt = undefined;
  }

  return {
    blocked, reconcile, deliveries,
    get delivery() { return delivery; },
    get unread() { return unread(); },
    /** Its workstation says what this session takes. */
    get says() { return context().sends !== undefined; },
    get why() { return doubt() ? draft.sent!.why : outcome === 'kept' ? why : ''; },
    get misread() { return misread(); },
    /** The field holds a text that left, or that is about to: nobody changes it. */
    get locked() { return draft.sent !== undefined; },
    /** This text may be in the session: the same one can leave again, or it goes from this field. */
    get doubt() { return doubt(); },
    restoreAttachmentReceipt() {
      if (doubt() && delivery?.expected && delivery.echo && delivery.status === 'applied') {
        end('applied');
        draft.kept?.settled('applied', draft.text);
      }
    },
    /** The session and its control can take it now. */
    get retries() {
      const { send, unsure, canAcquire, epoch } = terminal.snapshot();
      if (hasFiles() && (!context().files || epoch === undefined || draft.sent?.fileEpoch !== epoch)) return false;
      return doubt() && !held() && !tap && (unsure ? canAcquire : ['send', 'take'].includes(send));
    },
    /** A live message of the person: when it is the text of this field, it arrived. */
    said(text: string, key: string) {
      const place = context().place;
      if (!place || deliveries.some(entry => entry.echo === key)) return;
      const matches = deliveries.filter(entry => !entry.inputId && !entry.echo && entry.place &&
        (entry.status === 'pending' || entry.status === 'applied' || entry.status === 'unconfirmed') &&
        (entry.expected ?? entry.content).trim() === text.trim());
      const echo = matches.find(entry => entry.status === 'applied') ?? (matches.length === 1 ? matches[0] : undefined);
      // An ambiguous echo can place a send after its receipt. It cannot settle the draft.
      if (!echo && current && delivery?.place === place && matches.includes(delivery)) current.echo ??= key;
      if (echo?.place !== place) return;
      if (echo.status === 'applied') { echo.echo = key; return; }
      const { sent } = draft;
      if (echo === delivery && current && !sent) current.echo ??= key;
      if (echo !== delivery || sent?.place !== place) return;
      echo.echo = key;
      sent.shown = true;
      if (current?.attached) {
        current.echo = key;
        if (current.returned) finish('applied');
        return;
      }
      if (!current) {
        end('applied');
        report('applied');
        draft.restoredLeft = draft.restoredDraft = undefined;
        draft.kept?.settled('applied', draft.text);
      }
    },
    /** The next text opens the terminal again by itself. */
    get seen() {
      const { unsure, canAcquire } = terminal.snapshot();
      return seen && unsure && canAcquire;
    },
    retry() {
      if (this.retries) {
        if (delivery) { report('pending'); follow(); } else record('pending');
        go(undefined, true);
      }
    },
    canRetryFile(id: number | undefined) {
      return !!delivery && delivery.id === id && delivery.status === 'kept' &&
        (delivery.reason === 'file-cut' || delivery.reason === 'file-gone') &&
        hasFiles() && !draft.sent && !blocked();
    },
    retryFile(id: number) {
      if (this.canRetryFile(id)) this.send(draft.text);
    },
    /** Only this field forgets it. What the session holds stays there. */
    clear() {
      if (!doubt()) return;
      draft.text = '';
      draft.files = draft.fileError = undefined;
      draft.restoredLeft = draft.restoredDraft = undefined;
      release('cleared');
      delivery = undefined;
      seen = true;
      draft.kept?.settled('cleared', '');
      changed();
    },
    /** The field holds a text without an answer: `takeBack` opens it again. */
    get held() { return doubt() || outcome === 'uncertain'; },
    /** Its text is a draft again. It may be in the session: that stays said, and nothing leaves by itself. */
    takeBack() {
      if (!this.held) return;
      current = undefined;
      release('');
      delivery = undefined;
      draft.unsure = seen = true;
      changed();
    },
    /** The session takes no text any more, and not for a moment only. */
    get over() { return !current && (away() === 'unavailable' || (this.shut && closedFor(context()) === 'unsendable')); },
    /** No text leaves. A stop still does. */
    get shut() {
      const now = context();
      return (now.answers === false && now.requests > 0) || (unread() && !current && closedFor(now) !== '');
    },
    fenceRevision() {
      fencedEpoch = terminal.snapshot().epoch;
      if (current?.key) finish('uncertain');
    },
    get outcome() { return !outcome && (doubt() || (draft.unsure && draft.text)) ? 'unconfirmed' : outcome; },
    get controlNotice() {
      return outcome === 'kept' || outcome === 'stopUnsent' ? terminal.snapshot().controlNotice : undefined;
    },
    get draft() { return hasFiles() && draft.sent && !draft.sent.doubt ? '' : draft.text; },
    get hasFiles() { return hasFiles(); },
    get fileOffer() { return context().files; },
    get draftFiles() { return draft.sent && !draft.sent.doubt ? [] : draft.files ?? []; },
    /** The files that the last tap could not send. */
    get unsentFiles() { return delivery?.status === 'kept' && !doubt() ? delivery.files?.map(({ id }) => id) ?? [] : []; },
    get fileError() { return draft.sent && !draft.sent.doubt ? undefined : draft.fileError; },
    get preparingFiles() { return preparing; },
    async addFiles(files: readonly File[], doc: Document) {
      const offer = context().files;
      if (!offer || draft.sent || current || preparing || disposed || !files.length) return;
      preparing = true;
      draft.fileError = undefined;
      changed();
      try {
        for (const source of files) {
          if (disposed || context().files !== offer) break;
          if ((draft.files?.length ?? 0) >= offer.maxFiles) { draft.fileError = 'file-many'; break; }
          const picked = await prepareFile(source, offer, doc);
          if (disposed || context().files !== offer) break;
          if (typeof picked === 'string') draft.fileError = picked;
          else (draft.files ??= []).push(picked);
        }
      } finally {
        preparing = false;
        changed();
      }
    },
    removeFile(id: string | undefined) {
      if (!id || draft.sent || current) return;
      draft.files = draft.files?.filter(file => file.id !== id);
      draft.fileError = undefined;
      changed();
    },
    /** What a tap does now: it can take control first. */
    get reach() { return terminal.snapshot().send; },
    get running() { return !context().plain && running() !== undefined; },
    /** The stop left, and the answer has not ended yet. */
    get stopping() { return halt !== undefined && halt.silent === undefined && context().turn?.key === halt.turn; },
    get mayHaveArrived() {
      return draft.restoredLeft !== undefined && draft.text === draft.restoredLeft.text && !current && !doubt();
    },
    get keptReady() {
      return draft.restoredDraft !== undefined && !draft.restoredLeft && !!draft.text && !current && !doubt()
        ? draft.restoredDraft : undefined;
    },
    /** A receipt can arrive before the input method commits any text. */
    protectDraft() { if (current) current.prefixChanged = true; },
    edit(value: string, appended = false) {
      if ((current && outcome === 'uncertain') || draft.sent) return;
      if (current && (!appended || !value.startsWith(current.content))) current.prefixChanged = true;
      draft.text = value;
      if (!value) { draft.unsure = undefined; draft.restoredLeft = undefined; draft.restoredDraft = undefined; }
      else {
        if (draft.restoredLeft && value !== draft.restoredLeft.text) draft.restoredLeft = undefined;
        if (draft.restoredDraft !== undefined) draft.restoredDraft = undefined;
      }
      if (!current) outcome = '';
      draft.kept?.edited(value);
    },
    send(message: string) {
      if (blocked() || delivery?.status === 'pending' || draft.sent || message !== draft.text || (!message.trim() && !hasFiles())) { changed(); return; }
      if (hasFiles() && new TextEncoder().encode(line()).length > FILE_TEXT_BYTES) {
        record('kept');
        why = 'file-text';
        outcome = 'kept';
        report('kept', why);
        changed();
        return;
      }
      if (new TextEncoder().encode(message).length > 8192 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(message)) {
        record('invalid');
        outcome = 'invalid';
        changed();
        return;
      }
      const size = context().plain && !direct() && !hasFiles() ? new TextEncoder().encode(line()).length : 2;
      // One sign alone reads as a key.
      if (size < 2 || size > LINE_BYTES) {
        const invalid = size < 2 ? 'short' : 'oversize';
        outcome = invalid;
        record(invalid);
        changed();
        return;
      }
      record('pending');
      if (single()) draft.sent = {};
      go(direct() ? fencedEpoch : undefined);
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
      if (outcome === 'cleared' || draft.sent) return;
      if (delivery?.status === 'uncertain' || delivery?.status === 'unconfirmed') delivery.checked = true;
      current = undefined;
      outcome = '';
    },
    dispose() {
      disposed = true;
      if (!draft.sent && (current || outcome === 'unconfirmed')) draft.unsure = true;
      const uploading = current?.attached && request;
      if (draft.sent && !draft.sent.doubt) {
        if (current && !uploading) draft.sent.doubt = true;
        else draft.sent = undefined;
      }
      if (delivery?.status === 'pending') report(current && !uploading ? draft.sent ? 'unconfirmed' : 'uncertain' : 'kept',
        uploading ? 'file-cut' : undefined);
      tap = undefined;
      clearTimeout(deadline);
      forgetHalt();
      request?.abort();
      request = current = undefined;
      outcome = '';
    },
  };
}
export type Commands = ReturnType<typeof commands>;
