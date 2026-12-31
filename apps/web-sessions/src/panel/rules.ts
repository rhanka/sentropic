import type { DriveRule, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { driveKinds } from '../../../../packages/llm-mesh/src/sessions/tags.js';
import { browser } from '../browser.js';
import type { DriveState } from '../store/drive.js';
import { button, call, element, label, reasonText } from './client.js';
import { confirmAction } from './confirm.js';
import { text } from './text.js';

export function showRules(root: HTMLElement) {
  const words = text.p1.rules;
  const region = element('details');
  const status = element('p');
  status.setAttribute('role', 'status');
  const items = element('div');
  const form = element('form');
  const from = element('select');
  const to = element('select');
  const mode = element('select');
  const warning = element('p');
  const returned = element('input');
  returned.type = 'checkbox';
  const kinds = driveKinds.map(kind => {
    const checked = element('input');
    checked.type = 'checkbox';
    checked.checked = true;
    return { kind, checked };
  });
  const number = (value: number, max: number) => {
    const input = element('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(max);
    input.value = input.defaultValue = String(value);
    input.required = true;
    return input;
  };
  const daily = number(10, 50);
  const days = number(7, 30);
  const automatic = element('option', words.send);
  automatic.value = 'send';
  const ask = element('option', words.ask);
  ask.value = 'ask';
  mode.append(ask, automatic);
  const add = element('button', words.add);
  add.disabled = true;
  const resume = button(words.resume, () => run(call({ action: 'rules-resume' })));
  let records: readonly SessionRecord[] = [];
  let refreshing = 0;
  const name = (id: string) => {
    const record = records.find(row => row.id === id);
    return record ? `${record.name} · ${record.account} (${text.p1[record.accountKind]})` : text.p1.empty;
  };
  const route = (rule: Pick<DriveRule, 'from' | 'to'>) => `${name(rule.from)} → ${name(rule.to)}`;
  const report = (error: unknown) => { status.textContent = reasonText(error); };
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const showNotice = async () => {
    const { ruleNotice } = await browser.storage.session.get('ruleNotice');
    notice.textContent = ruleNotice ? reasonText(ruleNotice) : '';
  };
  const run = (promise: Promise<unknown>) => { void promise.then(refresh).catch(report); };
  function updateChoice() {
    const work = records.some(record => record.id === to.value && record.accountKind === 'work');
    automatic.disabled = work;
    if (work) mode.value = 'ask';
    warning.textContent = work ? words.work : '';
    add.disabled = !from.value || !to.value || from.value === to.value;
  }
  from.onchange = to.onchange = updateChoice;
  form.onsubmit = event => {
    event.preventDefault();
    if (add.disabled) return;
    const draft = { from: from.value, to: to.value, mode: mode.value === 'send' ? 'send' : 'ask',
      returnAnswer: returned.checked, kinds: kinds.filter(({ checked }) => checked.checked).map(({ kind }) => kind),
      maxPerDay: daily.valueAsNumber, days: days.valueAsNumber } as const;
    confirmAction(route(draft), () => run(call({ action: 'rule-add', draft }).then(() => form.reset())));
  };

  async function refresh() {
    const generation = ++refreshing;
    const { state, sessions } = await call<{ state: DriveState; sessions: readonly SessionRecord[] }>({ action: 'rules-list' });
    if (generation !== refreshing) return;
    records = sessions;
    for (const select of [from, to]) {
      const before = select.value;
      const blank = element('option', '');
      blank.value = '';
      select.replaceChildren(blank, ...records.map(record => {
        const option = element('option', name(record.id));
        option.value = record.id;
        return option;
      }));
      select.value = records.some(record => record.id === before) ? before : '';
    }
    updateChoice();
    resume.hidden = !state.paused && !state.pausedSites.length;
    items.replaceChildren(...state.rules.map(rule => {
      const card = element('section');
      const work = records.some(record => record.id === rule.to && record.accountKind === 'work');
      const tags = [words.instructions, ...rule.kinds.map(kind => `[[h2a:v1:${kind} ref=${rule.ref}]] ${words.sample} [[/h2a]]`)].join('\n');
      const limit = `${words[work ? 'ask' : rule.mode]} · ${words.daily} ${rule.maxPerDay} · ${words.until} ${new Date(rule.until).toLocaleDateString()}`;
      card.append(element('strong', route(rule)), element('p', limit), element('pre', tags),
        button(words.copy, () => { void navigator.clipboard.writeText(tags).catch(report); }));
      if (!work) card.append(button(words[rule.mode === 'ask' ? 'send' : 'ask'], () => confirmAction(`${route(rule)}\n${words.work}`, () =>
        run(call({ action: 'rule-mode', id: rule.id, mode: rule.mode === 'ask' ? 'send' : 'ask' })))));
      card.append(button(text.p1.comments.remove, () => confirmAction(route(rule), () => run(call({ action: 'rule-remove', id: rule.id })), true)));
      for (const proposal of state.proposals.filter(row => row.ruleId === rule.id && ['queued', 'ask', 'waiting', 'uncertain'].includes(row.phase))) {
        const row = element('div');
        if (proposal.phase === 'uncertain') row.append(element('p', text.p1.uncertain));
        else row.append(element('p', proposal.phase === 'waiting' ? words.waiting : words.ask), element('pre', proposal.text),
          button(text.p1.send, () => confirmAction(route(rule), () => run(call({ action: 'rule-approve', id: proposal.id })))));
        card.append(row);
      }
      return card;
    }));
  }

  form.append(label(words.from, from), label(words.to, to), label(words.mode, mode), warning, label(words.returned, returned),
    ...kinds.map(({ kind, checked }) => label(words[kind], checked)), label(words.daily, daily), label(words.days, days), add);
  region.append(element('summary', words.title), items, form, resume, status);
  root.append(notice, region);
  void showNotice().catch(report);
  region.ontoggle = () => { if (region.open) void refresh().catch(report); };
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && 'ruleNotice' in changes) void showNotice().catch(report);
    if (region.open && area === 'local' && 'drive' in changes) void refresh().catch(report);
  });
}
