import type { Generation } from '../../broker/protocol.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText } from '../i18n/text.ts';
import type { Values } from '../i18n/text.ts';

export interface StoppableTerminal {
  ch: number;
  sid: string;
  nodeId: string;
  generation: Generation;
  incarnation: string;
}

export type StopIfIncarnation = (target: StoppableTerminal, signal: AbortSignal) => Promise<'stopped' | 'stale' | 'refused'>;

/** `label` is a message, or a text that is not ours to translate; `null` when the caller writes it. */
export function action(parent: HTMLElement, label: MessageKey | { readonly text: string } | null, run: () => void, variant: 'secondary' | 'primary' | 'danger' | 'ghost' = 'secondary'): HTMLButtonElement {
  const button = parent.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'st-button st-button--sm st-button--' + variant;
  if (typeof label === 'string') setText(button, label);
  else if (label) button.textContent = label.text;
  button.addEventListener('click', run);
  parent.append(button);
  return button;
}

export interface ConfirmationOptions {
  /** Optional danger checkbox (e.g. « revoke the workstation key »); reported via `dangerChecked()`. */
  readonly dangerLabel?: MessageKey;
}

export function confirmation(
  parent: HTMLElement,
  confirm: MessageKey,
  cancel: MessageKey,
  run: () => void,
  onCancel?: () => void,
  options: ConfirmationOptions = {},
) {
  const panel = parent.ownerDocument.createElement('div');
  panel.className = 'st-card st-chatComposer__body';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  setLabel(panel, confirm);
  const prompt = parent.ownerDocument.createElement('p');
  panel.append(prompt);
  let danger: HTMLInputElement | undefined;
  if (options.dangerLabel) {
    const label = parent.ownerDocument.createElement('label');
    label.className = 'st-choice';
    danger = parent.ownerDocument.createElement('input');
    danger.type = 'checkbox';
    danger.checked = false;
    const caption = parent.ownerDocument.createElement('span');
    setText(caption, options.dangerLabel);
    label.append(danger, caption);
    panel.append(label);
  }
  action(panel, confirm, () => {
    if (panel.hidden) return;
    // Read the danger checkbox before hide() resets it.
    run();
    hide();
  });
  const dismiss = action(panel, cancel, () => { hide(); onCancel?.(); });
  parent.append(panel);
  function hide() {
    panel.hidden = true;
    prompt.textContent = '';
    if (danger) danger.checked = false;
  }
  return {
    show(message: MessageKey, values?: Values) {
      setText(prompt, message, values);
      panel.hidden = false;
      dismiss.focus();
    },
    hide,
    dangerChecked(): boolean {
      return danger?.checked ?? false;
    },
  };
}
