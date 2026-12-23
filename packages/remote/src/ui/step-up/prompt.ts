import { action } from '../session-controls/view.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setText } from '../i18n/text.ts';

export interface StepUpPromptPanel {
  show(message: MessageKey): void;
  setBusy(busy: boolean): void;
  setError(message: MessageKey): void;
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
  setText(panel, 'stepUp.name', 'aria-label');

  const prompt = doc.createElement('p');

  const detail = doc.createElement('p');
  detail.className = 'st-field__error';
  detail.setAttribute('role', 'alert');

  panel.append(prompt, detail);

  // r3: the popup normally opens synchronously on the first click; this button is the
  // second explicit gesture, used when the browser blocked the popup or the hint was stale.
  const confirm = action(panel, '', () => {
    if (panel.hidden || confirm.disabled) return;
    onConfirm();
  }, 'primary');
  setText(confirm, 'stepUp.continue');

  setText(action(panel, '', () => {
    if (panel.hidden) return;
    onCancel();
  }), 'stepUp.cancel');

  parent.append(panel);

  return {
    show(message: MessageKey) {
      setText(prompt, message);
      detail.textContent = '';
      // Not re-enabled here: only `setBusy(false)` proves there is something to confirm.
      panel.hidden = false;
      confirm.focus();
    },
    setBusy(busy: boolean) {
      confirm.disabled = busy;
      if (busy) detail.textContent = '';
    },
    setError(message: MessageKey) {
      setText(detail, message);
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
