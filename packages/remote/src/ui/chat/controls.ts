import { action } from '../session-controls/view.ts';
import { decisions } from '../../chat/decisions.ts';
import type { Commands } from './commands.ts';
import type { Permission } from './model.ts';

const labels: Record<string, [string, string]> = {
  reacquire: ['Release and take control again after an agent change.', 'Relâche puis reprends le contrôle après le changement d’agent.'],
  observe: ['Take control to continue.', 'Prends le contrôle pour continuer.'],
  unavailable: ['Chat unavailable. Use the terminal.', 'Chat indisponible. Utilise le terminal.'],
  native: ['Answer on the workstation.', 'Réponds sur le poste.'],
  literal: ['This agent accepts input in the terminal only.', 'Cet agent accepte les messages dans le terminal uniquement.'],
  approval: ['A permission is pending.', 'Une autorisation est en attente.'],
  busy: ['Waiting for the agent to accept input.', 'En attente de la saisie sur le poste.'],
  pending: ['Waiting for workstation confirmation…', 'En attente de confirmation du poste…'],
  consumed: ['Decision refused. Check the request on the workstation.', 'Décision refusée. Vérifie la demande sur le poste.'],
  oversize: ['Message too large for the connection. Shorten it and retry.', 'Message trop long pour la connexion. Raccourcis-le puis réessaie.'],
  refused: ['Request refused. Check control and try again.', 'Demande refusée. Vérifie le contrôle et réessaie.'],
  uncertain: ['Delivery unknown. Check the workstation before continuing.', 'Résultat inconnu. Vérifie le poste avant de continuer.'],
  resolved: ['Resolved elsewhere.', 'Décision prise ailleurs.'],
  applied: ['Confirmed by the workstation.', 'Confirmation reçue du poste.'],
  invalid: ['Use one line of plain text up to 8 KiB.', 'Utilise une ligne de texte de 8 Kio maximum.'],
  expired: ['Request expired.', 'Demande expirée.'],
  cancelled: ['Cancelled', 'Annulée'],
  'allow-once': ['Allow once', 'Autoriser une fois'],
  deny: ['Deny', 'Refuser'],
};
export function controls(parent: HTMLElement, commands: Commands) {
  const doc = parent.ownerDocument;
  const fr = () => doc.documentElement.lang === 'fr';
  const label = (value: string) => labels[value]?.[fr() ? 1 : 0] ?? '';
  const composer = Object.assign(doc.createElement('st-chat-composer'), {
    slot: 'composer', preserveWhitespace: true, clearOnSubmit: false, stoppable: false,
  });
  const input = Object.assign(doc.createElement('textarea'), { rows: 2, autocomplete: 'off', spellcheck: false });
  const hint = doc.createElement('p');
  hint.setAttribute('role', 'status');
  composer.append(input);
  parent.append(composer);
  function emit(node: HTMLElement, type: string, detail: object) {
    node.dispatchEvent(new doc.defaultView!.CustomEvent(type, { bubbles: true, composed: true, detail }));
  }
  const submit = (source: 'submit' | 'keyboard') => emit(composer, 'st-submit', { message: input.value, source });
  const send = action(composer, '', () => submit('submit'), 'primary');
  composer.append(hint);
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || composing || event.isComposing || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) submit('keyboard');
  });
  input.addEventListener('input', () => emit(composer, 'st-draft-change', { value: input.value }));
  composer.addEventListener('st-draft-change', event => {
    if (input.disabled) return;
    commands.edit((event as CustomEvent).detail.value);
    render();
  });
  composer.addEventListener('st-submit', event => commands.send((event as CustomEvent).detail.message));

  function render(revoked = false) {
    input.disabled = revoked;
    const reason = commands.blocked();
    const busy = commands.outcome === 'pending';
    input.readOnly = busy || commands.outcome === 'uncertain';
    if (input.value !== commands.draft) input.value = commands.draft;
    input.placeholder = fr() ? 'Message à l’agent' : 'Message the agent';
    input.setAttribute('aria-label', input.placeholder);
    send.textContent = fr() ? 'Envoyer le message' : 'Send message';
    send.disabled = !!reason || !input.value.trim();
    hint.textContent = [...new Set([label(commands.outcome), label(reason)])].filter(Boolean).join(' ');
    Object.assign(composer, { value: input.value, busy, disabled: !!reason, sendLabel: send.textContent,
      placeholder: input.placeholder, inputAriaLabel: input.placeholder, error: hint.textContent || undefined });
  }

  function permission(node: HTMLElement, card: Permission) {
    const reason = commands.blocked(card);
    const choices = decisions.map((value, i) => ({ value, label: label(value),
      variant: (['primary', 'secondary'] as const)[i] }));
    if (!node.childElementCount) {
      node.append(doc.createElement('strong'), doc.createElement('pre'), doc.createElement('p'));
      for (const { value, variant } of choices) action(node, '', () => {
        emit(node, 'st-permission-choice', { approvalId: card.approvalId, toolCallId: card.toolCallId, value });
      }, variant);
      node.addEventListener('st-permission-choice', event => {
        const { approvalId, toolCallId, value } = (event as CustomEvent).detail;
        if (node.isConnected && approvalId === card.approvalId && toolCallId === card.toolCallId) commands.choose(card, value);
      });
    }
    node.children[0].textContent = card.toolName + ' · ' + card.scope;
    node.children[1].textContent = card.target + '\n' + card.detail;
    node.children[2].textContent = card.value ? label(card.value) || label('resolved') : label(reason);
    node.querySelectorAll('button').forEach((button, i) => {
      button.textContent = choices[i].label;
      button.disabled = !!reason;
      button.hidden = !!card.value;
    });
    const properties = { choices, controlled: true, cancelValue: null, disabled: !!reason, pending: reason === 'pending',
      toolName: card.toolName, reason: card.target, detail: card.detail, scope: card.scope,
      error: card.value || reason === 'pending' ? undefined : label(reason) || undefined,
      approvalId: card.approvalId, toolCallId: card.toolCallId, value: card.value, expiresAt: card.expiresAt };
    Object.assign(node, properties);
    return properties;
  }
  return { render, permission, focus() { input.focus(); } };
}
