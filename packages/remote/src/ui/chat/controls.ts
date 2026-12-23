import { messages } from '../i18n/messages.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Commands } from './commands.ts';
import type { Permission } from './model.ts';

export function controls(parent: HTMLElement, commands: Commands) {
  const doc = parent.ownerDocument;
  const label = (value: string) => Object.hasOwn(messages, `chat.${value}`) ? t(doc, `chat.${value}` as MessageKey) : '';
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
  const send = action(composer, 'chat.send', () => submit('submit'), 'primary');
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
    setLabel(input, 'chat.message', 'placeholder');
    setLabel(input, 'chat.message');
    setText(send, 'chat.send');
    send.disabled = !!reason || !input.value.trim();
    hint.textContent = [...new Set([label(commands.outcome), label(reason)])].filter(Boolean).join(' ');
    Object.assign(composer, { value: input.value, busy, disabled: !!reason, sendLabel: send.textContent,
      placeholder: input.placeholder, inputAriaLabel: input.placeholder, error: hint.textContent || undefined });
  }

  function permission(node: HTMLElement, card: Permission) {
    const reason = commands.blocked(card);
    if (!node.childElementCount) node.append(doc.createElement('strong'), doc.createElement('pre'), doc.createElement('p'));
    node.children[0].textContent = card.toolName + ' · ' + card.scope;
    node.children[1].textContent = card.target + '\n' + card.detail;
    const notice = label(card.value ? (['expired', 'cancelled'].includes(card.value) ? card.value : 'resolved') : reason);
    node.children[2].textContent = notice;
    // Zero choices: the renderer offers no button and emits no intent for this request.
    const properties = { choices: [], controlled: true, cancelValue: null, disabled: true, pending: false,
      toolName: card.toolName, reason: card.target, detail: card.detail, scope: card.scope,
      error: card.value ? undefined : notice || undefined,
      approvalId: undefined, toolCallId: card.toolCallId, value: card.value, expiresAt: card.expiresAt };
    Object.assign(node, properties);
    return properties;
  }
  return { render, permission, focus() { input.focus(); } };
}
