import { button, element } from './client.js';
import { text } from './text.js';

export function confirmAction(summary: string | HTMLElement, onConfirm?: () => void, deletion = false) {
  const dialog = element('dialog');
  const close = () => dialog.close();
  const cancel = button(text.p1.cancel, close);
  dialog.append(typeof summary === 'string' ? element('p', summary) : summary);
  if (onConfirm) {
    const validate = button(text.p1.confirm, () => { close(); onConfirm(); });
    if (deletion) validate.className = 'danger';
    dialog.append(validate);
  }
  dialog.append(cancel);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
}
