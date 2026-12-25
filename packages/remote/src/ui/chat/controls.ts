import { icon } from '../ds/icons.ts';
import { messages } from '../i18n/messages.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Commands } from './commands.ts';

// What keeps a text says the same here and in the terminal.
const SHARED: Readonly<Record<string, MessageKey>> = {
  kept: 'terminal.send.refused', unconfirmed: 'terminal.send.uncertain', unsure: 'control.unsure',
};

/** The field has this many rows at most, where its browser cannot give it the height of its text: the sheet does it elsewhere. */
const ROWS = 5;

/** The field of the conversation, always open, and its one button: send, or stop the answer that goes on. `agent`: who reads it. */
export function controls(parent: HTMLElement, commands: Commands, agent: () => string) {
  const doc = parent.ownerDocument;
  const label = (value: string) => {
    const key = SHARED[value] ?? `chat.${value}`;
    return Object.hasOwn(messages, key) ? t(doc, key as MessageKey) : '';
  };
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
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || composing || event.isComposing || event.shiftKey || touch?.matches) return;
    event.preventDefault();
    if (!event.repeat) submit('keyboard');
  });
  input.addEventListener('input', () => { fit(); emit(composer, 'st-draft-change', { value: input.value }); });
  composer.addEventListener('st-draft-change', event => {
    if (input.disabled || input.readOnly) return;
    commands.edit((event as CustomEvent).detail.value);
    render();
  });
  composer.addEventListener('st-submit', event => commands.send((event as CustomEvent).detail.message));
  composer.addEventListener('st-stop', () => commands.stop());

  /** The name of the button: an arrow or a square says the gesture, and the name what comes with it. */
  function name(inactive = false): MessageKey {
    if (inactive) return 'chat.send';
    const { reach, running, stopping } = commands;
    if (stopping) return 'chat.stopping';
    if (reach === 'asking') return 'control.requesting';
    if (reach === 'take') return running ? 'chat.takeStop' : 'terminal.takeSend';
    return running ? 'chat.stop' : 'chat.send';
  }

  /** `inactive`: at rest in viewing only, the field stays in sight but takes no text and promises no send. */
  function render(closed = false, hidden = composer.hidden, inactive = false) {
    if ((hidden || inactive) && composer.contains(doc.activeElement)) (doc.activeElement as HTMLElement).blur();
    composer.hidden = hidden;
    composer.toggleAttribute('data-inactive', inactive);
    // A text that can no longer leave can still be copied.
    input.disabled = inactive || closed && !commands.draft;
    const reason = commands.blocked();
    const { outcome, reach, running, stopping } = commands;
    const busy = outcome === 'pending';
    input.readOnly = closed || outcome === 'uncertain';
    if (input.value !== commands.draft) {
      input.value = commands.draft;
      fit();
    }
    const who = agent() === 'Claude' ? 'Claude' : '';
    for (const attribute of ['placeholder', 'aria-label']) setLabel(input, who ? 'chat.messageTo' : 'chat.message', attribute, { agent: who });
    const stoppable = running && !inactive;
    const glyph = stoppable ? 'stop' : 'send';
    if (main.dataset.icon !== glyph) {
      main.dataset.icon = glyph;
      main.replaceChildren(icon(doc, glyph));
    }
    const said = name(inactive);
    setLabel(main, said);
    setLabel(main, said, 'title');
    const held = doc.activeElement === main;
    main.disabled = closed || inactive || reach === 'off' || reach === 'over' || (running ? stopping : !!reason || !input.value.trim());
    // A closed button drops the keyboard: the next text can be written at once. A phone would open its own over the answer.
    if (!hidden && held && main.disabled && !touch?.matches) input.focus();
    hint.textContent = inactive ? '' : [...new Set([label(outcome), reason === 'waiting' || reason === 'approval' ? '' : label(reason)])].filter(Boolean).join(' ');
    Object.assign(composer, { value: input.value, busy: busy || stoppable, stoppable, disabled: main.disabled, sendLabel: t(doc, said),
      stopLabel: t(doc, said), placeholder: input.placeholder, inputAriaLabel: input.placeholder, error: hint.textContent || undefined });
  }

  return { render, focus() { if (!composer.hidden) input.focus(); } };
}
