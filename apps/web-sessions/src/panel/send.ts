import type { Delivery } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { ActionRefused, button, call, element, label, reasonText } from './client.js';
import { text } from './text.js';

export function sendPanel(id: string, onSent: (turnKey: string) => void, maxChars = 30_000,
  onBindingLost?: () => void, stopVersion = () => 0) {
  const words = text.p1;
  const region = element('div');
  const status = element('p');
  status.setAttribute('role', 'status');
  const draft = element('textarea');
  draft.maxLength = maxChars;
  draft.rows = 3;
  const confirmation = element('div');
  let pending: { inputId: string; localText?: string } | undefined;
  let busy = false;
  const report = (error: unknown) => {
    if (onBindingLost && (error instanceof Error ? error.message : error) === 'first_question_bound') {
      status.textContent = '';
      onBindingLost();
    } else status.textContent = reasonText(error);
  };
  const send = button(words.send, () => { void submit(); });
  const copy = button(words.copy, () => { void navigator.clipboard.writeText(draft.value).catch(report); });
  const yes = button(words.yes, () => { void resolve(true); });
  const no = button(words.no, () => { void resolve(false); });
  confirmation.append(element('p', words.sentQuestion), yes, no);
  region.append(label(words.message, draft), send, copy, status, confirmation);

  function update() {
    draft.disabled = busy || !!pending;
    send.disabled = copy.disabled = draft.disabled || !draft.value.trim();
    confirmation.hidden = !pending;
    yes.disabled = no.disabled = busy;
  }

  async function findPending() {
    const inputId = await call<string | undefined>({ action: 'unconfirmed', id });
    if (inputId) {
      pending = { inputId };
      status.textContent = words.uncertain;
    }
  }

  async function submit() {
    if (busy || pending || !draft.value.trim()) return;
    const inputId = crypto.randomUUID();
    const version = stopVersion();
    const message = draft.value;
    busy = true;
    status.textContent = words.sending;
    update();
    try {
      const delivery = await call<Delivery>({ action: 'send', id, inputId, text: message });
      if (delivery.disposition === 'applied') {
        draft.value = '';
        status.textContent = words.sent;
        if (delivery.turnKey && version === stopVersion()) onSent(delivery.turnKey);
      } else if (delivery.disposition === 'refused') {
        report(delivery.reason);
      } else hold(inputId, message);
    } catch (error) {
      if (error instanceof ActionRefused) {
        report(error);
        if (error.message === 'unconfirmed') await findPending().catch(report);
      } else hold(inputId, message);
    } finally { busy = false; update(); }
  }

  function hold(inputId: string, localText: string) {
    pending = { inputId, localText };
    draft.value = '';
    status.textContent = words.uncertain;
  }

  async function resolve(sent: boolean) {
    if (!pending || busy) return;
    const { inputId, localText } = pending;
    busy = true;
    update();
    try {
      const stored = await call<string | undefined>({ action: 'unconfirmed', id });
      const restored = stored === inputId
        ? await call<string | undefined>({ action: 'resolve-send', id, inputId, sent })
        : undefined;
      if (!sent) draft.value = restored ?? localText ?? draft.value;
      pending = undefined;
      status.textContent = sent ? words.sent : '';
      await findPending();
    } catch (error) { report(error); }
    finally { busy = false; update(); }
  }

  draft.oninput = update;
  busy = true;
  update();
  void findPending().catch(report).finally(() => { busy = false; update(); });
  return region;
}
