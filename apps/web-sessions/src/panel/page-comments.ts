import type { Delivery, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { commentOwner, createPageComments, maxCommentChars } from '../store/comments.js';
import { digestText } from '../store/id.js';
import { composeComments } from '../viewer/compose.js';
import { button, call, element, label, reasonText } from './client.js';
import { confirmAction } from './confirm.js';
import { text } from './text.js';

export function showPageComments(root: HTMLElement) {
  const words = text.p1.comments;
  const store = createPageComments();
  const section = element('section');
  const selection = element('textarea');
  selection.readOnly = true;
  selection.rows = 5;
  const passage = label(words.passage, selection);
  passage.hidden = true;
  const body = element('textarea');
  body.maxLength = maxCommentChars;
  const status = element('p');
  status.setAttribute('role', 'status');
  const preview = element('pre');
  const list = element('ul');
  const destination = element('select');
  const report = (error: unknown) => { status.textContent = reasonText(error); };
  let id: string | undefined;
  let request = 0;

  async function refresh(page: string) {
    const rows = await store.listByTarget(commentOwner, { kind: 'artifact', id: page });
    const sessions = await call<readonly SessionRecord[]>({ action: 'list' });
    if (page !== id) return;
    const selected = destination.value;
    const placeholder = element('option', words.target);
    placeholder.value = '';
    destination.replaceChildren(placeholder, ...sessions.map(record => {
      const option = element('option', `${record.name} · ${record.account}`);
      option.value = record.id;
      return option;
    }));
    if (sessions.some(record => record.id === selected)) destination.value = selected;
    list.replaceChildren(...rows.map(row => {
      const item = element('li', row.body);
      item.append(button(words.remove, () => confirmAction(row.body, () => {
        void store.delete(commentOwner, row.id).then(() => refresh(page)).catch(report);
      }, true)));
      return item;
    }));
    preview.textContent = composeComments(selection.value, rows, words);
    send.disabled = !preview.textContent || !destination.value;
  }

  const send = button(text.p1.send, () => {
    const message = preview.textContent;
    const page = id;
    const target = destination.value;
    if (!page || !target || !message) return;
    confirmAction(destination.selectedOptions[0].textContent ?? '', () => {
      send.disabled = true;
      void call<Delivery>({ action: 'send-comments', id: target, inputId: crypto.randomUUID(), pageId: page, text: message })
        .then(outcome => {
          status.textContent = outcome.disposition === 'applied' ? text.p1.sent
            : outcome.disposition === 'uncertain' ? text.p1.uncertain : reasonText(outcome.reason);
        }, report).finally(() => { send.disabled = !preview.textContent || !destination.value; });
    });
  });
  destination.onchange = () => { send.disabled = !preview.textContent || !destination.value; };
  const add = button(words.add, () => {
    const page = id;
    if (!page || !body.value.trim()) return;
    const { selectionStart: start, selectionEnd: end } = selection;
    if (!passage.hidden && end - start > maxCommentChars) { report('too_long'); return; }
    const sectionKey = !passage.hidden && end > start ? `${start}:${end}` : undefined;
    add.disabled = true;
    void store.add(commentOwner, { tenant: commentOwner, author: { id: 'owner' }, body: body.value.trim(),
      target: { kind: 'artifact', id: page, sectionKey } }).then(() => {
      if (id === page) body.value = '';
      return refresh(page);
    }).catch(report).finally(() => { add.disabled = false; });
  });
  section.hidden = send.disabled = true;
  section.append(button(words.choose, () => { passage.hidden = !passage.hidden; if (!passage.hidden) selection.focus(); }),
    passage, label(words.comment, body), add, list, label(words.target, destination), send, preview, status);
  root.append(section);
  return async (source: string, plain: string) => {
    const current = ++request;
    id = undefined;
    section.hidden = true;
    const page = await digestText(source);
    if (current !== request) return;
    id = page;
    selection.value = plain;
    body.value = status.textContent = '';
    preview.textContent = '';
    destination.replaceChildren();
    passage.hidden = send.disabled = true;
    section.hidden = false;
    await refresh(page).catch(report);
  };
}
