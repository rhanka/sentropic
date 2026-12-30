import type { Delivery, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { button, call, element, label, reasonText } from './client.js';
import { confirmAction } from './confirm.js';
import { text } from './text.js';

export function forwardButton(source: SessionRecord, answer: string, report: (message: string) => void) {
  const words = text.p1;
  const destination = words.comments.target;
  async function choose() {
    const sessions = (await call<readonly SessionRecord[]>({ action: 'list' })).filter(row => row.id !== source.id);
    if (!sessions.length) { report(words.empty); return; }
    const select = element('select');
    for (const target of sessions) {
      const option = element('option', `${target.name} · ${target.account} (${words[target.accountKind]})`);
      option.value = target.id;
      select.append(option);
    }
    const message = `${words.rules.aiPrefix(source.name)}\n\n${answer}`;
    const content = element('div');
    content.append(label(destination, select), element('pre', message));
    confirmAction(content, () => {
      void call<Delivery>({ action: 'send', id: select.value, inputId: crypto.randomUUID(), text: message }).then(delivery =>
        report(delivery.disposition === 'applied' ? words.sent : delivery.disposition === 'uncertain' ? words.uncertain
          : reasonText(delivery.reason)), error => report(reasonText(error)));
    });
  }
  return button(words.forward, () => { void choose().catch(error => report(reasonText(error))); });
}
