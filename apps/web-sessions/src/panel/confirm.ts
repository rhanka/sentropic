import { button, element } from './client.js';
import { text } from './text.js';

export function confirmAction(summary: string | HTMLElement, onConfirm: () => void, deletion = false) {
  const dialog = element('dialog');
  const close = () => dialog.close();
  const validate = button(text.p1.confirm, () => { close(); onConfirm(); });
  const cancel = button(text.p1.cancel, close);
  if (deletion) validate.className = 'danger';
  dialog.append(typeof summary === 'string' ? element('p', summary) : summary, validate, cancel);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
}
