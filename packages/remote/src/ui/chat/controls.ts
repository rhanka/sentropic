import { icon } from '../ds/icons.ts';
import { messages } from '../i18n/messages.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Commands } from './commands.ts';
import { draftInput } from './drafts.ts';
import { surfaceOf } from './surface.ts';

// What keeps a text says the same here and in the terminal.
const SHARED: Readonly<Record<string, MessageKey>> = {
  kept: 'terminal.send.refused', unconfirmed: 'terminal.send.uncertain', unsure: 'control.unsure',
};

/** The field has this many rows at most, where its browser cannot give it the height of its text: the sheet does it elsewhere. */
const ROWS = 5;

/** These keep a field closed for a while. It says so itself. */
const CLOSED = ['approval', 'waiting', 'unstated', 'unsendable', 'busy', 'blocked', 'stuck', 'stalled'];

/** Keep the visible button and the command's delivery status in sync, including after a reconnect. */
export function controlState(doc: Document, commands: Commands, closed: boolean, hasStatus: boolean, approval: MessageKey = 'chat.approval') {
  const label = (value: string) => {
    if (value === 'approval') return t(doc, approval);
    const own = `chat.unread.${value}`;
    const key = value === 'unconfirmed' && !commands.doubt ? SHARED[value] : value === 'unconfirmed' && !commands.unread ? 'chat.unconfirmed'
      : (commands.unread || (commands.says && value === 'connecting') || (value === 'kept' && commands.why)) && Object.hasOwn(messages, own) ? own : SHARED[value] ?? `chat.${value}`;
    return Object.hasOwn(messages, key) ? t(doc, key as MessageKey, { sign: '', word: '', ...commands.misread }) : '';
  };
  const { draft, outcome, reach, running, stopping } = commands;
  const held = commands.blocked();
  // Without a thread, what was cut is the session itself.
  const reason = commands.says && hasStatus && held === 'cut' ? 'connecting' : held;
  // An empty thread says « no messages yet », and not why a text cannot leave.
  const own = ['unsendable', 'unstated', 'busy', 'blocked', 'stuck', 'stalled', commands.misread?.key].includes(reason);
  // Without a text, there is none to keep while the conversation comes: a line there would only come and go.
  const reasonText = (reason === 'connecting' ? !draft : hasStatus && !own) ? '' : label(reason);
  // A receipt for an earlier message must not suggest a pending approval succeeded.
  const hint = commands.why ? label(outcome) + ' ' + label('why.' + commands.why) : (outcome === 'applied' && reason === 'approval') ||
    ((outcome === 'kept' || (outcome === 'unconfirmed' && !commands.doubt)) && (reasonText || (hasStatus && reason === 'waiting'))) ?
    reasonText : label(outcome) || reasonText;
  const actionKey: MessageKey = stopping ? 'chat.stopping' : running ? 'chat.stop' :
    reach === 'asking' ? 'chat.sending' : 'chat.send';
  // Nothing can leave, and nothing is written yet: a draft would wait for nothing. While the agent works, it waits for the end.
  const idle = commands.says && !draft && ['waiting', 'unstated', 'unsendable', 'blocked', 'stuck'].includes(reason);
  const readOnly = closed || outcome === 'uncertain' || commands.locked || commands.shut || idle;
  /** How a text that did not leave comes back to the person: in the field, or as a copy when nobody writes there any more. */
  const back = !draft ? undefined : readOnly && (closed || commands.over) ? 'copy' : commands.held ? 'field' : undefined;
  /** What stands in the empty field in place of its invitation. It is not said again under it. */
  const why = readOnly && !draft && CLOSED.includes(reason) ? label(reason) : '';
  const fieldReason = closed ? 'feed.closed' : held;
  const fieldWhy = CLOSED.includes(fieldReason) || ['feed.closed', 'cut', 'connecting', 'unavailable', 'late',
    commands.misread?.key].includes(fieldReason) ? label(fieldReason) : '';
  const stopNotice = ['unstopped', 'stopUnsent', 'stopLate', 'stopBehind'].includes(outcome) ? label(outcome) : '';
  const mayHaveArrived = commands.mayHaveArrived;
  const keptReady = commands.keptReady;
  const restoredNotice = mayHaveArrived ? t(doc, 'chat.mayHaveArrived')
    : keptReady !== undefined ? t(doc, 'chat.keptReady', { name: keptReady || t(doc, 'sessions.unnamed') }) : '';
  const finalHint = hint === why ? '' : hint;
  return {
    draft, back, running, actionKey, why, fieldWhy, stopNotice, mayHaveArrived, restoredNotice,
    hint: finalHint || restoredNotice, controlNotice: commands.controlNotice,
    fileOffer: commands.fileOffer, draftFiles: commands.draftFiles.slice(), fileError: commands.fileError,
    preparingFiles: commands.preparingFiles, unsentFiles: commands.unsentFiles,
    disabled: closed && !draft, readOnly,
    blocked: closed || (reach === 'off' && !commands.seen) || reach === 'over' ||
      (running ? stopping : commands.shut || reach === 'asking' || !!reason || (!draft.trim() && !commands.hasFiles)),
  };
}

export type ControlState = ReturnType<typeof controlState>;

/** The field of the conversation, always open, and its one button: send, or stop the answer that goes on. `agent`: who reads it. */
export function controls(parent: HTMLElement, commands: Commands, agent: () => string) {
  const surface = surfaceOf(parent);
  if (surface) return surface.composer(parent, commands);
  const doc = parent.ownerDocument;
  const composer = Object.assign(doc.createElement('st-chat-composer'), {
    slot: 'composer', preserveWhitespace: true, clearOnSubmit: false,
  });
  const input = Object.assign(doc.createElement('textarea'), { rows: 1, autocomplete: 'off', spellcheck: false });
  const hint = doc.createElement('p');
  hint.setAttribute('role', 'status');
  composer.append(input);
  parent.append(composer);
  function emit(node: HTMLElement, type: string, detail?: object) {
    node.dispatchEvent(new doc.defaultView!.CustomEvent(type, { bubbles: true, composed: true, detail }));
  }
  const submit = (source: 'submit' | 'keyboard') => emit(composer, 'st-submit', { message: input.value, source });
  const main = action(composer, null, () => { if (commands.running) emit(composer, 'st-stop'); else submit('submit'); }, 'primary');
  composer.append(hint);
  const win = doc.defaultView!;
  const sized = win.CSS?.supports?.('field-sizing', 'content');
  function fit() {
    if (sized) return;
    input.rows = 1;
    while (input.rows < ROWS && input.scrollHeight > input.clientHeight) input.rows++;
  }
  // Out of sight a field has no height, and another width gives its text other lines: its rows are counted again.
  if (!sized) new win.ResizeObserver(fit).observe(input);
  // The keyboard of a phone has one key for a new line: it does not send. A physical one has two.
  const touch = win.matchMedia?.('(hover: none) and (pointer: coarse)');
  let composing = false;
  const edits = draftInput();
  input.addEventListener('compositionstart', () => { composing = true; commands.protectDraft(); });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || composing || event.isComposing || event.shiftKey || touch?.matches) return;
    event.preventDefault();
    if (!event.repeat) submit('keyboard');
  });
  input.addEventListener('beforeinput', event => edits.before(input, event as InputEvent));
  input.addEventListener('input', event => {
    fit();
    emit(composer, 'st-draft-change', { value: input.value, appended: edits.after(input, event as InputEvent) });
  });
  composer.addEventListener('st-draft-change', event => {
    if (input.disabled || input.readOnly) return;
    const { value, appended } = (event as CustomEvent).detail;
    commands.edit(value, appended);
    render();
  });
  composer.addEventListener('st-submit', event => commands.send((event as CustomEvent).detail.message));
  composer.addEventListener('st-stop', () => commands.stop());

  function render(closed = false, hasStatus = false, _live?: boolean, _partial?: boolean, approval?: MessageKey) {
    // A text that can no longer leave can still be copied.
    const { disabled, readOnly, running, actionKey: said, blocked, why, hint: status } = controlState(doc, commands, closed, hasStatus, approval);
    input.disabled = disabled;
    const busy = commands.outcome === 'pending';
    input.readOnly = readOnly;
    if (input.value !== commands.draft) {
      input.value = commands.draft;
      fit();
    }
    const who = agent();
    for (const attribute of ['placeholder', 'aria-label']) setLabel(input, who ? 'chat.messageTo' : 'chat.message', attribute, { agent: who });
    if (why) input.placeholder = why;
    const glyph = running ? 'stop' : 'send';
    if (main.dataset.icon !== glyph) {
      main.dataset.icon = glyph;
      main.replaceChildren(icon(doc, glyph));
    }
    setLabel(main, said);
    setLabel(main, said, 'title');
    const held = doc.activeElement === main;
    main.disabled = blocked;
    // A closed button drops the keyboard: the next text can be written at once. A phone would open its own over the answer.
    if (held && main.disabled && !touch?.matches) input.focus();
    hint.textContent = status;
    Object.assign(composer, { value: input.value, busy: busy || running, stoppable: running, disabled: main.disabled, sendLabel: t(doc, said),
      stopLabel: t(doc, said), placeholder: input.placeholder, inputAriaLabel: input.placeholder, error: hint.textContent || undefined });
  }

  return { render, focus() { input.focus(); } };
}
