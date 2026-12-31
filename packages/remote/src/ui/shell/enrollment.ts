import { messages } from '../i18n/messages.ts';
import type { MessageKey } from '../i18n/messages.ts';
import { setText, t } from '../i18n/text.ts';

const detailNames = ['enrol.workstation', 'enrol.site', 'enrol.fingerprint', 'enrol.usages'] as const;

export function enrollmentPage(root: HTMLElement, ceremonyRef: string, send: typeof fetch) {
  const doc = root.ownerDocument;
  const api = '/api/v1/enrollment/';
  const controller = new AbortController();
  const { signal } = controller;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string) =>
    Object.assign(doc.createElement(tag), { className });
  const panel = el('main', 'st-empty-state remote-enrollment');
  const card = el('section', 'st-empty-state__content st-card');
  const title = el('h1', 'st-empty-state__title');
  const prompt = el('form', 'st-field');
  const label = Object.assign(el('label', 'st-field__label'), { htmlFor: 'workstation-code' });
  const code = Object.assign(el('input', 'st-control st-control--md'), {
    id: label.htmlFor, required: true, pattern: '[A-Z2-7]{10}', maxLength: 10, autocomplete: 'off', spellcheck: false,
  });
  const check = el('button', 'st-button st-button--md st-button--primary');
  prompt.append(label, code, check);
  const review = el('section', 'st-field');
  const details = el('dl', 'st-typography--align-start');
  const names = [0, 1, 2, 3].map(() => el('dt', 'st-field__label'));
  const values = names.map(name => {
    const field = el('dd', 'st-codeSnippet__code');
    details.append(name, field);
    return field;
  });
  values[2].tabIndex = -1;
  const message = el('p', 'st-empty-state__message');
  const decision = Object.assign(el('form', 'st-filterBar'), { method: 'post', target: '_blank', rel: 'noopener' });
  const hidden = (name: string, value: string) => Object.assign(doc.createElement('input'), { type: 'hidden', name, value });
  const token = hidden('code', '');
  const service = hidden('service', 'remote');
  const approve = el('button', 'st-button st-button--md st-button--primary');
  const deny = el('button', 'st-button st-button--md st-button--secondary');
  decision.append(hidden('ceremonyRef', ceremonyRef), token, service, approve, deny);
  review.append(details, message, decision);
  const status = el('p', 'st-empty-state__message');
  status.setAttribute('role', 'status');
  const home = Object.assign(el('a', 'st-button st-button--md st-button--ghost'), { href: '/' });
  card.append(title, prompt, status, home);
  panel.append(card);
  root.append(panel);
  let state: 'waiting' | 'invalid' | 'failed' | 'expired' | 'approved' | 'denied' | 'retry' | undefined;
  let requestedUsages: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function formatUsages() {
    const words = requestedUsages.map(usage => Object.hasOwn(messages, `enrol.usage.${usage}`)
      ? t(doc, `enrol.usage.${usage}` as MessageKey) : usage);
    const joined = words.length > 1 ? words.slice(0, -1).join(', ') + t(doc, 'enrol.and') + words.at(-1) : (words[0] ?? '');
    return joined ? joined[0].toUpperCase() + joined.slice(1) : '';
  }
  function localize() {
    setText(title, 'enrol.title');
    setText(label, 'enrol.code');
    setText(check, 'enrol.check');
    names.forEach((name, i) => { setText(name, detailNames[i]); });
    if (requestedUsages.length > 0) values[3].textContent = formatUsages();
    setText(message, 'enrol.review');
    setText(approve, 'confirmation.confirm');
    setText(deny, 'confirmation.cancel');
    setText(home, 'enrol.home');
    if (state) setText(status, `enrol.${state}`);
    else status.textContent = '';
  }
  function update(next: typeof state) {
    state = next;
    check.disabled = code.disabled = approve.disabled = deny.disabled = state === 'waiting';
    if (state === 'expired' || state === 'approved' || state === 'denied') {
      prompt.remove();
      review.remove();
      code.value = token.value = '';
      home.focus();
    }
    localize();
  }
  async function submit(action: 'view' | 'approve' | 'deny', until: number) {
    try {
      const response = await send(api + action, {
        method: 'POST', credentials: 'same-origin', signal, redirect: 'error',
        body: new URLSearchParams({ ceremonyRef, code: token.value, ...(action === 'approve' ? { service: 'remote' } : {}) }),
      });
      if (response.status === 410) return update('expired');
      const body = await response.json();
      if (signal.aborted) return;
      if (action !== 'view' && response.status === 403 && body.code === 'step-up-required') {
        if (Date.now() >= until) return update('retry');
        timer = setTimeout(() => void submit(action, until), 1500);
        return;
      }
      if (!response.ok) return update(body.code === 'ceremony-code-invalid' ? 'invalid' : 'failed');
      if (action === 'view') {
        if (!Array.isArray(body.usages) || body.usages.length === 0 || body.usages.some((u: unknown) => typeof u !== 'string')) {
          return update('failed');
        }
        requestedUsages = body.usages;
        [body.deviceName, body.publicOrigin, body.fingerprint].forEach((v, i) => { values[i].textContent = v; });
        prompt.replaceWith(review);
        update(undefined);
        // Never a button: the Enter that sent the code would approve before the comparison.
        values[2].focus();
      } else update(action === 'approve' ? 'approved' : 'denied');
    } catch { if (!signal.aborted) update('failed'); }
  }
  prompt.onsubmit = event => {
    event.preventDefault();
    token.value = code.value.trim().toUpperCase();
    check.disabled = code.disabled = true;
    void submit('view', 0);
  };
  decision.onsubmit = event => {
    if (event.submitter !== approve && event.submitter !== deny) return event.preventDefault();
    const action = event.submitter === approve ? 'approve' : 'deny';
    service.disabled = action !== 'approve';
    decision.action = api + 'start-' + action;
    update('waiting');
    void submit(action, Date.now() + 300000);
  };
  update(/^[A-Za-z0-9_-]{1,128}$/u.test(ceremonyRef) ? undefined : 'expired');
  return { localize, dispose() { controller.abort(); clearTimeout(timer); panel.remove(); } };
}
