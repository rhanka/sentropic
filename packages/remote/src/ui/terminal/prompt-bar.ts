import type { Draft } from '../chat/drafts.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Outcome } from './submission.ts';

/** What one tap on the send button does now. `over`: this session takes nothing any more. */
export type SendState = 'send' | 'take' | 'asking' | 'sending' | 'off' | 'over';
const sendLabels: Record<SendState, MessageKey> = {
  send: 'terminal.send', take: 'terminal.takeSend', asking: 'control.requesting', sending: 'terminal.sending',
  off: 'terminal.send', over: 'terminal.send',
};

export interface PromptBarOptions {
  /** What was written here and has not been sent. It outlives this field. */
  draft?: Draft;
  /** Runs now, or once control is there: taking control and sending is one gesture. */
  withControl(run: () => void): void;
  /** Sends a text and its return, then says once what became of it. */
  submit(text: string, done: (outcome: Outcome) => void): boolean;
  sendKey(data: string): boolean;
  /** The person writes a text. */
  edited?(): void;
  /** They press the return key while the button is closed: their text does not leave. */
  closed?(): void;
  focusTerminal(): void;
}

const INTERRUPT = '\x03';
// The label of a key is its symbol, or a message when its name depends on the language.
const quickChips: readonly (readonly [MessageKey | { readonly text: string }, string])[] = [
  [{ text: '1' }, '1'], [{ text: '2' }, '2'], [{ text: '3' }, '3'], ['key.escape', '\x1b'], [{ text: 'Tab' }, '\t'],
  [{ text: '↑' }, '\x1b[A'], [{ text: '↓' }, '\x1b[B'], [{ text: '←' }, '\x1b[D'], [{ text: '→' }, '\x1b[C'],
  [{ text: 'Ctrl-C' }, INTERRUPT], ['key.enter', '\r'],
];

export function mountPromptBar(parent: HTMLElement, options: PromptBarOptions) {
  const doc = parent.ownerDocument;
  const bar = doc.createElement('div');
  bar.className = 'st-chatComposer';
  const form = doc.createElement('form');
  form.className = 'st-chatComposer__actions';
  const input = Object.assign(doc.createElement('input'), {
    type: 'text', className: 'st-control st-control--md',
    autocomplete: 'off', spellcheck: false, enterKeyHint: 'send',
  });
  const draft = options.draft ?? { text: '' };
  input.value = draft.text;
  input.addEventListener('input', () => { draft.text = input.value; options.edited?.(); });
  setLabel(input, 'terminal.command', 'placeholder');
  setLabel(input, 'terminal.sendLine');
  const sendButton = Object.assign(doc.createElement('button'), { type: 'submit', className: 'st-button st-button--primary st-button--md' });
  form.append(input, sendButton);
  const chips = doc.createElement('div');
  chips.className = 'st-filterBar';
  chips.setAttribute('role', 'group');
  setLabel(chips, 'terminal.keys');
  let state: SendState;
  let keys: boolean;
  let interrupt: boolean;
  const opens = (data: string) => data === INTERRUPT ? interrupt : keys;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (sendButton.disabled || (state !== 'send' && state !== 'take')) return;
    if (input.value) options.withControl(send);
    else input.focus();
  });
  // A browser tells this form nothing of a return while its button is closed.
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && sendButton.disabled && !input.readOnly && input.value) options.closed?.();
  });
  function send() {
    // Read when it leaves: what goes is what the field shows.
    const text = draft.text = input.value;
    options.submit(text, (outcome) => {
      // Only what left goes: a text written meanwhile stays, and so does one that did not arrive.
      if (outcome === 'sent' && input.value.startsWith(text)) draft.text = input.value = input.value.slice(text.length);
    });
  }
  const chipButtons = quickChips.map(([label, data]) =>
    action(chips, label, () => {
      if (opens(data) && options.sendKey(data)) options.focusTerminal();
    }),
  );
  bar.append(form, chips);
  parent.append(bar);
  /**
   * The field is always open: a text can wait in it for control, or for the workstation. The keys need control.
   * `early`: nothing leaves before the output of now is there. The button has its words already: nothing moves then.
   * `stops`: a Ctrl-C can go through when no other key does.
   */
  function show(next: SendState, control: boolean, early = false, stops = control) {
    state = next;
    keys = control;
    interrupt = stops;
    setText(sendButton, sendLabels[next]);
    sendButton.disabled = early || next === 'off' || next === 'over';
    input.readOnly = next === 'over';
    chips.setAttribute('aria-disabled', String(!control && !stops));
    chipButtons.forEach((chip, at) => { chip.disabled = !opens(quickChips[at][1]); });
  }
  show('off', false);
  return {
    show,
    /** The keys come into sight, under the end of the terminal. */
    reveal() { chips.scrollIntoView({ block: 'nearest' }); },
    clear() { draft.text = input.value = ''; },
    dispose() { show('over', false); bar.remove(); },
  };
}
