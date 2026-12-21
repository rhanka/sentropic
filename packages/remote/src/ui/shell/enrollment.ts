const labels = {
  en: {
    title: 'Enroll this workstation', code: '10-character code from h2a', check: 'Review request',
    details: ['Workstation', 'Site', 'Key fingerprint', 'Permissions'], home: 'Back to Remote',
    review: 'Compare the fingerprint with your terminal. Approve Remote for this workstation only. It can view and control sessions you choose to share.',
    usages: { 'sessions.observe': 'view', 'sessions.operate': 'control' } as Record<string, string>,
    and: ' and ',
    approve: 'Approve with passkey', deny: 'Deny with passkey', waiting: 'Complete authentication in the new tab.',
    invalid: 'Check the code in your terminal and try again.', failed: 'Request failed. Try again.',
    expired: 'Request expired or unavailable. Start enrollment again.', approved: 'Workstation enrolled.',
    denied: 'Request denied.', retry: 'Authentication timed out. Try again.',
  },
  fr: {
    title: 'Inscrire ce poste', code: 'Code à 10 caractères affiché par h2a', check: 'Examiner la demande',
    details: ['Poste', 'Site', 'Empreinte de la clé', 'Autorisations'], home: 'Retour à Remote',
    review: 'Compare l’empreinte avec celle du terminal. Autorise Remote pour ce poste uniquement. Il pourra voir et contrôler les sessions que tu choisis de partager.',
    usages: { 'sessions.observe': 'voir', 'sessions.operate': 'contrôler' } as Record<string, string>,
    and: ' et ',
    approve: 'Approuver avec une clé d’accès', deny: 'Refuser avec une clé d’accès',
    waiting: 'Termine l’authentification dans le nouvel onglet.',
    invalid: 'Vérifie le code dans le terminal et réessaie.', failed: 'Échec de la demande. Réessaie.',
    expired: 'Demande expirée ou indisponible. Relance l’inscription.', approved: 'Poste inscrit.',
    denied: 'Demande refusée.', retry: 'Délai d’authentification écoulé. Réessaie.',
  },
};

export function enrollmentPage(root: HTMLElement, ceremonyRef: string, send: typeof fetch) {
  const doc = root.ownerDocument;
  const api = '/api/v1/enrollment/';
  const controller = new AbortController();
  const { signal } = controller;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string) =>
    Object.assign(doc.createElement(tag), { className });
  const panel = el('main', 'st-empty-state');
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
  const message = el('p', 'st-empty-state__message');
  const decision = Object.assign(el('form', 'st-filterBar'), { method: 'post', target: '_blank', rel: 'noopener' });
  const hidden = (name: string, value: string) => Object.assign(doc.createElement('input'), { type: 'hidden', name, value });
  const token = hidden('code', '');
  const service = hidden('service', 'remote');
  const approve = el('button', 'st-button st-button--md st-button--primary');
  const deny = el('button', 'st-button st-button--md st-button--danger');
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
  function formatUsages(text: (typeof labels)['en']) {
    const words = requestedUsages.map(usage => text.usages[usage] ?? usage);
    const joined = words.length > 1 ? words.slice(0, -1).join(', ') + text.and + words.at(-1) : (words[0] ?? '');
    return joined ? joined[0].toUpperCase() + joined.slice(1) : '';
  }
  function localize() {
    const text = labels[doc.documentElement.lang === 'fr' ? 'fr' : 'en'];
    title.textContent = text.title;
    label.textContent = text.code;
    check.textContent = text.check;
    names.forEach((name, i) => { name.textContent = text.details[i]; });
    if (requestedUsages.length > 0) values[3].textContent = formatUsages(text);
    message.textContent = text.review;
    approve.textContent = text.approve;
    deny.textContent = text.deny;
    home.textContent = text.home;
    status.textContent = state ? text[state] : '';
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
        approve.focus();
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
