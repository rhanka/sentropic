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
  /** Optional danger checkbox, reported via `dangerChecked()`. Ticked, it adds its effect to the text and names the button. */
  readonly danger?: { readonly caption: MessageKey; readonly effect: MessageKey; readonly confirm: MessageKey };
  /** Called when the panel opens or closes. */
  readonly onToggle?: (open: boolean) => void;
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
  const prompt = parent.ownerDocument.createElement('p');
  panel.append(prompt);
  let danger: HTMLInputElement | undefined;
  let shown: { messages: readonly MessageKey[]; values?: Values } | undefined;
  if (options.danger) {
    const label = parent.ownerDocument.createElement('label');
    label.className = 'st-choice';
    danger = parent.ownerDocument.createElement('input');
    danger.type = 'checkbox';
    danger.checked = false;
    const caption = parent.ownerDocument.createElement('span');
    setText(caption, options.danger.caption);
    danger.addEventListener('change', render);
    label.append(danger, caption);
    panel.append(label);
  }
  const accept = action(panel, confirm, () => {
    if (panel.hidden) return;
    // Read the danger checkbox before hide() resets it.
    run();
    hide();
  });
  const dismiss = action(panel, cancel, () => { hide(); onCancel?.(); });
  render();
  parent.append(panel);
  function render() {
    const name = danger?.checked ? options.danger!.confirm : confirm;
    setLabel(panel, name);
    setText(accept, name);
    if (shown) setText(prompt, danger?.checked ? [...shown.messages, options.danger!.effect] : shown.messages, shown.values);
    else prompt.textContent = '';
  }
  function hide() {
    if (panel.hidden) return;
    panel.hidden = true;
    shown = undefined;
    if (danger) danger.checked = false;
    render();
    options.onToggle?.(false);
  }
  return {
    show(message: MessageKey | readonly MessageKey[], values?: Values) {
      shown = { messages: typeof message === 'string' ? [message] : message, values };
      render();
      panel.hidden = false;
      options.onToggle?.(true);
      dismiss.focus();
    },
    hide,
    dangerChecked(): boolean {
      return danger?.checked ?? false;
    },
  };
}
