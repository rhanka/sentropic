import type { Generation } from '../../broker/protocol.ts';
import { messages } from '../i18n/messages.ts';

export interface StoppableTerminal {
  ch: number;
  sid: string;
  nodeId: string;
  generation: Generation;
  incarnation: string;
}

export type StopIfIncarnation = (target: StoppableTerminal, signal: AbortSignal) => Promise<'stopped' | 'stale' | 'refused'>;

export const controlMessages = {
  granted: 'You have control',
  released: 'Viewing only',
  'taken-back': 'Control taken back on the workstation',
  'lost-link': 'Control lost with the workstation connection',
  'idle-released': 'Control released after inactivity',
  // Cond5 row 16: the workstation's own lease clock jumped and it released
  // the lease; the page must not show a bare or stale control indicator.
  'clock-jump': 'Control released: the workstation clock jumped',
  'refused-held': 'Another connection holds control',
  'refused-recent-human': 'Someone recently used this terminal locally',
  'refused-step-up-required': messages['stepUp.step-up-required'].en,
};

export function action(parent: HTMLElement, label: string, run: () => void, variant: 'secondary' | 'primary' | 'danger' | 'ghost' = 'secondary'): HTMLButtonElement {
  const button = parent.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'st-button st-button--sm st-button--' + variant;
  button.textContent = label;
  button.addEventListener('click', run);
  parent.append(button);
  return button;
}

export interface ConfirmationOptions {
  /** Optional danger checkbox (e.g. « revoke the workstation key »); reported via `dangerChecked()`. */
  readonly dangerLabel?: string;
}

export function confirmation(
  parent: HTMLElement,
  confirm: string,
  cancel: string,
  run: () => void,
  onCancel?: () => void,
  options: ConfirmationOptions = {},
) {
  const panel = parent.ownerDocument.createElement('div');
  panel.className = 'st-card st-chatComposer__body';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', confirm);
  const prompt = parent.ownerDocument.createElement('p');
  panel.append(prompt);
  let danger: HTMLInputElement | undefined;
  if (options.dangerLabel) {
    const label = parent.ownerDocument.createElement('label');
    label.className = 'st-choice';
    danger = parent.ownerDocument.createElement('input');
    danger.type = 'checkbox';
    danger.checked = false;
    label.append(danger, options.dangerLabel);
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
    show(message: string) {
      prompt.textContent = message;
      panel.hidden = false;
      dismiss.focus();
    },
    hide,
    dangerChecked(): boolean {
      return danger?.checked ?? false;
    },
  };
}
