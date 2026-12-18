import { action } from '../session-controls/view.ts';

export interface PromptBarOptions {
  sendLine(data: string): boolean;
  sendKey(data: string): boolean;
  focusTerminal(): void;
}

const quickChips: readonly (readonly [string, string])[] = [
  ['1 (Approve)', '1\r'], ['2 (Deny)', '2\r'], ['Esc', '\x1b'], ['Tab', '\t'],
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['Ctrl-C', '\x03'], ['Enter', '\r'],
];

export function mountPromptBar(parent: HTMLElement, options: PromptBarOptions) {
  const doc = parent.ownerDocument;
  const bar = doc.createElement('div');
  bar.className = 'remote-prompt-bar';
  const form = doc.createElement('form');
  form.className = 'remote-prompt-form';
  const input = Object.assign(doc.createElement('input'), {
    type: 'text', className: 'remote-prompt-input', placeholder: 'Type a prompt or reply…',
    autocomplete: 'off', spellcheck: false,
  });
  input.setAttribute('aria-label', 'Send prompt or reply');
  const sendButton = Object.assign(doc.createElement('button'), { type: 'submit', textContent: 'Send' });
  form.append(input, sendButton);
  const chips = doc.createElement('div');
  chips.className = 'remote-actions remote-quick-chips';
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', 'Terminal keys');
  let enabled = false;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (enabled && input.value.length && options.sendLine(input.value + '\r')) input.value = '';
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
