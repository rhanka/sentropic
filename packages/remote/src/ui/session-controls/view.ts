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
  readonly danger?: boolean;
  /** Called when the panel opens or closes. */
  readonly onToggle?: (open: boolean) => void;
}

export function confirmation(
  parent: HTMLElement,
  title: MessageKey,
  run: () => void,
  onCancel?: () => void,
  options: ConfirmationOptions = {},
) {
  const panel = parent.ownerDocument.createElement('div');
  panel.className = 'st-card remote-confirmation';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  setLabel(panel, title);
  const heading = parent.ownerDocument.createElement('h2');
  setText(heading, title);
  const prompt = parent.ownerDocument.createElement('p');
  panel.append(heading, prompt);
  action(panel, 'confirmation.confirm', () => {
    if (panel.hidden) return;
    run();
    hide();
  }, options.danger ? 'danger' : 'primary');
  const dismiss = action(panel, 'confirmation.cancel', () => { hide(); onCancel?.(); });
  parent.append(panel);
  function hide() {
    if (panel.hidden) return;
    panel.hidden = true;
    prompt.textContent = '';
    options.onToggle?.(false);
  }
  return {
    show(message: MessageKey | readonly MessageKey[], values?: Values) {
      setText(prompt, message, values);
      panel.hidden = false;
      options.onToggle?.(true);
      dismiss.focus();
    },
    hide,
  };
}
