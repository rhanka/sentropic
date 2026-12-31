import type { SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import type { ConversationApproval } from '../worker/sessions.js';
import { siteNames, type WebProvider } from '../sites/addresses.js';
import { activeTabId, button, call, element, label, reasonText } from './client.js';
import { confirmAction } from './confirm.js';
import { text } from './text.js';

export function showSessions(root: HTMLElement, select: (record?: SessionRecord) => void) {
  const words = text.p1;
  const section = element('section');
  const selection = element('select');
  const empty = element('p', words.empty);
  const status = element('p');
  status.setAttribute('role', 'status');
  let records: readonly SessionRecord[] = [];
  let approval: ConversationApproval | undefined;
  const report = (error: unknown) => { status.textContent = reasonText(error); };
  const form = element('form');
  const name = element('input');
  const account = element('input');
  const kind = element('select');
  const first = element('div');
  const firstQuestion = element('pre');
  const confirm = element('button', words.confirm);
  confirm.type = 'submit';
  for (const field of [name, account]) {
    field.required = true;
    field.maxLength = 80;
  }
  for (const value of ['work', 'personal'] as const) {
    const option = element('option', words[value]);
    option.value = value;
    kind.append(option);
  }
  form.hidden = true;
  const cancel = button(words.cancel, () => { form.hidden = true; approval = undefined; form.reset(); });
  first.append(element('strong', words.bind), firstQuestion, element('p', words.bindHelp));
  form.append(first, label(words.name, name), label(words.account, account), label(words.accountKind, kind), confirm, cancel);

  const add = button(words.add, () => {
    add.disabled = true;
    status.textContent = '';
    form.hidden = true;
    approval = undefined;
    void activeTabId().then(tabId => call<ConversationApproval>({ action: 'identify', tabId })).then(result => {
      approval = result;
      first.hidden = !result.addressless;
      firstQuestion.textContent = result.firstQuestion ?? '';
      form.hidden = false;
      cancel.focus();
    }, report).finally(() => { add.disabled = false; });
  });
  form.onsubmit = event => {
    event.preventDefault();
    if (!approval || confirm.disabled) return;
    confirm.disabled = add.disabled = cancel.disabled = true;
    const fields = { name: name.value, account: account.value, accountKind: kind.value === 'work' ? 'work' : 'personal' } as const;
    void call<SessionRecord>({ action: 'add', approval, fields }).then(async saved => {
      form.hidden = true;
      approval = undefined;
      form.reset();
      status.textContent = '';
      await refresh(saved.id);
    }).catch(report).finally(() => { confirm.disabled = add.disabled = cancel.disabled = false; });
  };
  selection.onchange = () => select(records.find(record => record.id === selection.value));
  const remove = button(words.remove, () => {
    const id = selection.value;
    if (!id) return;
    confirmAction(words.removeQuestion, () => {
      remove.disabled = true;
      void call({ action: 'remove', id }).then(() => refresh(selection.value === id ? undefined : selection.value))
        .catch(error => { remove.disabled = !records.length; report(error); });
    }, true);
  });
  remove.disabled = true;
  async function refresh(preferred?: string) {
    records = await call<readonly SessionRecord[]>({ action: 'list' });
    selection.replaceChildren(...records.map(record => {
      const site = siteNames[record.provider as WebProvider];
      const option = element('option', `${site ? `${site} · ` : ''}${record.name} · ${record.account} (${words[record.accountKind]})`);
      option.value = record.id;
      return option;
    }));
    if (preferred) selection.value = preferred;
    empty.hidden = records.length !== 0;
    selection.disabled = remove.disabled = !records.length;
    select(records.find(record => record.id === selection.value));
  }
  section.append(label(words.sessions, selection), add, remove, empty, form, status);
  root.append(section);
  void refresh().catch(report);
}
