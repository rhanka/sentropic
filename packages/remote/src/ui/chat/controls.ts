import { icon } from '../ds/icons.ts';
import { messages } from '../i18n/messages.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Commands } from './commands.ts';

// What keeps a text says the same here and in the terminal.
const SHARED: Readonly<Record<string, MessageKey>> = {
  kept: 'terminal.send.refused', unconfirmed: 'terminal.send.uncertain', unsure: 'control.unsure',
};

/** The field of the conversation, always open, and its one button: send, or stop the answer that goes on. */
export function controls(parent: HTMLElement, commands: Commands) {
  const doc = parent.ownerDocument;
  const label = (value: string) => {
    const key = SHARED[value] ?? `chat.${value}`;
    return Object.hasOwn(messages, key) ? t(doc, key as MessageKey) : '';
  };
  const composer = Object.assign(doc.createElement('st-chat-composer'), {
    slot: 'composer', preserveWhitespace: true, clearOnSubmit: false,
  });
  const input = Object.assign(doc.createElement('textarea'), { rows: 2, autocomplete: 'off', spellcheck: false });
  const hint = doc.createElement('p');
  hint.setAttribute('role', 'status');
  composer.append(input);
  parent.append(composer);
  function emit(node: HTMLElement, type: string, detail?: object) {
    node.dispatchEvent(new doc.defaultView!.CustomEvent(type, { bubbles: true, composed: true, detail }));
  }
  const submit = (source: 'submit' | 'keyboard') => emit(composer, 'st-submit', { message: input.value, source });
  const main = action(composer, null, () => { if (commands.running) emit(composer, 'st-stop'); else submit('submit'); }, 'primary');
  main.classList.add('remote-touch');
  const words = doc.createElement('span');
  composer.append(hint);
  // The keyboard of a phone has one key for a new line: it does not send. A physical one has two.
  const touch = doc.defaultView?.matchMedia?.('(hover: none) and (pointer: coarse)');
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || composing || event.isComposing || event.shiftKey || touch?.matches) return;
    event.preventDefault();
    if (!event.repeat) submit('keyboard');
  });
  input.addEventListener('input', () => emit(composer, 'st-draft-change', { value: input.value }));
  composer.addEventListener('st-draft-change', event => {
    if (input.disabled || input.readOnly) return;
    commands.edit((event as CustomEvent).detail.value);
    render();
  });
  composer.addEventListener('st-submit', event => commands.send((event as CustomEvent).detail.message));
  composer.addEventListener('st-stop', () => commands.stop());

  /** The name of the button. Its words show when they say more than its icon. */
  function name(): MessageKey {
    const { reach, running, stopping } = commands;
    if (stopping) return 'chat.stopping';
    if (reach === 'asking') return 'control.requesting';
    if (reach === 'take') return running ? 'chat.takeStop' : 'terminal.takeSend';
    return running ? 'chat.stop' : 'chat.send';
  }

  function render(closed = false) {
    // A text that can no longer leave can still be copied.
    input.disabled = closed && !commands.draft;
    const reason = commands.blocked();
    const { outcome, reach, running, stopping } = commands;
    const busy = outcome === 'pending';
    input.readOnly = closed || outcome === 'uncertain';
    if (input.value !== commands.draft) input.value = commands.draft;
    setLabel(input, 'chat.message', 'placeholder');
    setLabel(input, 'chat.message');
    const glyph = running ? 'stop' : 'send';
    if (main.dataset.icon !== glyph) {
      main.dataset.icon = glyph;
      main.replaceChildren(icon(doc, glyph), words);
    }
    const said = name();
    setLabel(main, said);
    setLabel(main, said, 'title');
    setText(words, said);
    words.hidden = said === 'chat.send' || said === 'chat.stop';
    const held = doc.activeElement === main;
    main.disabled = closed || reach === 'off' || reach === 'over' || (running ? stopping : !!reason || !input.value.trim());
    // A closed button drops the keyboard: the next text can be written at once. A phone would open its own over the answer.
    if (held && main.disabled && !touch?.matches) input.focus();
    hint.textContent = [...new Set([label(outcome), label(reason)])].filter(Boolean).join(' ');
    Object.assign(composer, { value: input.value, busy: busy || running, stoppable: running, disabled: main.disabled, sendLabel: t(doc, said),
      stopLabel: t(doc, said), placeholder: input.placeholder, inputAriaLabel: input.placeholder, error: hint.textContent || undefined });
  }

  return { render, focus() { input.focus(); } };
}
