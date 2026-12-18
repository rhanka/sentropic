import { action } from '../session-controls/view.ts';

export interface PromptBarOptions {
  sendLine(data: string): boolean;
  sendKey(data: string): boolean;
  focusTerminal(): void;
}

const quickChips: readonly (readonly [string, string, string?])[] = [
  ['1 (Approve)', '1\r', '1 (Accepter)'], ['2 (Deny)', '2\r', '2 (Refuser)'], ['Esc', '\x1b', 'Échap'], ['Tab', '\t'],
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['Ctrl-C', '\x03'], ['Enter', '\r', 'Entrée'],
];

export function mountPromptBar(parent: HTMLElement, options: PromptBarOptions) {
  const doc = parent.ownerDocument;
  const bar = doc.createElement('div');
  bar.className = 'st-chatComposer';
  const form = doc.createElement('form');
  form.className = 'st-chatComposer__actions';
  const input = Object.assign(doc.createElement('input'), {
    type: 'text', className: 'st-control st-control--md', placeholder: 'Type a prompt or reply…',
    autocomplete: 'off', spellcheck: false,
  });
  input.setAttribute('aria-label', 'Send prompt or reply');
  const sendButton = Object.assign(doc.createElement('button'), { type: 'submit', className: 'st-button st-button--primary st-button--md', textContent: 'Send' });
  form.append(input, sendButton);
  const chips = doc.createElement('div');
  chips.className = 'st-filterBar';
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
  function localize(fr: boolean) {
    input.placeholder = fr ? 'Écris une consigne ou une réponse…' : 'Type a prompt or reply…';
    input.setAttribute('aria-label', fr ? 'Envoyer une consigne ou une réponse' : 'Send prompt or reply');
    sendButton.textContent = fr ? 'Envoyer' : 'Send';
    chips.setAttribute('aria-label', fr ? 'Touches du terminal' : 'Terminal keys');
    quickChips.forEach(([label, , french], i) => { chipButtons[i].textContent = fr && french ? french : label; });
  }
  return { setEnabled, localize, dispose() { setEnabled(false); input.value = ''; bar.remove(); } };
}
