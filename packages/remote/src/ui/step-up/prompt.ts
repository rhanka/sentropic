import { action } from '../session-controls/view.ts';
import { STEP_UP_CANCEL_LABEL, STEP_UP_CONTINUE_LABEL } from './port.ts';

export interface StepUpPromptPanel {
  show(message: string): void;
  setBusy(busy: boolean): void;
  setError(message: string): void;
  hide(): void;
  isVisible(): boolean;
}

export function createStepUpPrompt(
  parent: HTMLElement,
  onConfirm: () => void,
  onCancel: () => void,
): StepUpPromptPanel {
  const doc = parent.ownerDocument;
  const panel = doc.createElement('div');
  panel.className = 'st-card st-chatComposer__body remote-step-up';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Confirmation passkey');

  const prompt = doc.createElement('p');

  const detail = doc.createElement('p');
  detail.className = 'st-field__error';
  detail.setAttribute('role', 'alert');

  panel.append(prompt, detail);

  // r3: the popup normally opens synchronously on the first click; this button is the
  // second explicit gesture, used when the browser blocked the popup or the hint was stale.
  const confirm = action(panel, STEP_UP_CONTINUE_LABEL, () => {
    if (panel.hidden || confirm.disabled) return;
    onConfirm();
  }, 'primary');

  action(panel, STEP_UP_CANCEL_LABEL, () => {
    if (panel.hidden) return;
    onCancel();
  });

  parent.append(panel);

  return {
    show(message: string) {
      prompt.textContent = message;
      detail.textContent = '';
      // Not re-enabled here: only `setBusy(false)` proves there is something to confirm.
      panel.hidden = false;
      confirm.focus();
    },
    setBusy(busy: boolean) {
      confirm.disabled = busy;
      if (busy) detail.textContent = '';
    },
    setError(message: string) {
      detail.textContent = message;
      confirm.disabled = false;
    },
    hide() {
      panel.hidden = true;
      prompt.textContent = '';
      detail.textContent = '';
      confirm.disabled = false;
    },
    isVisible() {
      return !panel.hidden;
    },
  };
}
