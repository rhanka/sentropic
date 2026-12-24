import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Outcome } from './submission.ts';

export interface PromptBarOptions {
  /** Sends a text and its return, then says once what became of it. */
  submit(text: string, done: (outcome: Outcome) => void): void;
  sendKey(data: string): boolean;
  focusTerminal(): void;
}

// The label of a key is its symbol, or a message when its name depends on the language.
const quickChips: readonly (readonly [MessageKey | { readonly text: string }, string])[] = [
  [{ text: '1' }, '1'], [{ text: '2' }, '2'], [{ text: '3' }, '3'], ['key.escape', '\x1b'], [{ text: 'Tab' }, '\t'],
  [{ text: '↑' }, '\x1b[A'], [{ text: '↓' }, '\x1b[B'], [{ text: '←' }, '\x1b[D'], [{ text: '→' }, '\x1b[C'],
  [{ text: 'Ctrl-C' }, '\x03'], ['key.enter', '\r'],
];

export function mountPromptBar(parent: HTMLElement, options: PromptBarOptions) {
  const doc = parent.ownerDocument;
  const bar = doc.createElement('div');
  bar.className = 'st-chatComposer';
  const form = doc.createElement('form');
  form.className = 'st-chatComposer__actions';
  const input = Object.assign(doc.createElement('input'), {
    type: 'text', className: 'st-control st-control--md',
    autocomplete: 'off', spellcheck: false,
  });
  setLabel(input, 'terminal.command', 'placeholder');
  setLabel(input, 'terminal.sendLine');
  const sendButton = Object.assign(doc.createElement('button'), { type: 'submit', className: 'st-button st-button--primary st-button--md' });
  setText(sendButton, 'terminal.send');
  form.append(input, sendButton);
  const chips = doc.createElement('div');
  chips.className = 'st-filterBar';
  chips.setAttribute('role', 'group');
  setLabel(chips, 'terminal.keys');
  let enabled = false;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value;
    if (!enabled || !text) return;
    options.submit(text, (outcome) => {
      // Only what left goes: a text written meanwhile stays, and so does one that did not arrive.
      if (outcome === 'sent' && input.value.startsWith(text)) input.value = input.value.slice(text.length);
    });
  });
  const chipButtons = quickChips.map(([label, data]) =>
    action(chips, label, () => {
      if (!enabled) return;
      if (options.sendKey(data)) options.focusTerminal();
    }),
  );
  bar.append(form, chips);
  parent.append(bar);
  function setEnabled(next: boolean) {
    enabled = next;
    input.disabled = sendButton.disabled = !next;
    chips.setAttribute('aria-disabled', String(!next));
    for (const chip of chipButtons) chip.disabled = !next;
  }
  setEnabled(false);
  return { setEnabled, dispose() { setEnabled(false); input.value = ''; bar.remove(); } };
}
