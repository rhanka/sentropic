import { action } from '../session-controls/view.ts';

interface Workstation {
  enrolmentRef: string;
  deviceName: string;
  fingerprint: string;
  challengeId?: string;
  workspacePending?: boolean;
  clientMeta?: { clientVersion: string; platform: string; arch: string };
}

export function reviewWorkstations(parent: HTMLElement, send: typeof fetch) {
  const doc = parent.ownerDocument;
  const fr = doc.documentElement.lang === 'fr';
  const api = '/api/v1/enrollment/';
  const controller = new AbortController();
  const { signal } = controller;
  const request: RequestInit = { method: 'POST', credentials: 'same-origin', redirect: 'error', signal };
  const dialog = doc.createElement('dialog');
  dialog.className = 'st-card';
  const title = doc.createElement('h2');
  title.id = 'workstations-title';
  title.textContent = fr ? 'Postes inscrits' : 'Enrolled workstations';
  dialog.setAttribute('aria-labelledby', title.id);
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = fr ? 'Chargement…' : 'Loading…';
  const list = doc.createElement('section');
  dialog.append(title, status, list);
  const buttons: HTMLButtonElement[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function dispose() {
    controller.abort();
    clearTimeout(timer);
    dialog.remove();
  }
  action(dialog, fr ? 'Fermer' : 'Close', dispose);
  dialog.oncancel = dispose;
  parent.append(dialog);
  dialog.showModal();

  const failure = fr ? 'Vérification impossible. Rouvre la liste.' : 'Could not verify. Reopen the list.';
  async function finish(enrolmentRef: string, verify: boolean, until: number) {
    try {
      const response = await send('/enrolment/v1/' + (verify ? 'step-up/confirm' : 'revoke'), {
        ...request, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enrolmentRef }),
      });
      const result = await response.json();
      if (signal.aborted) return;
      if (response.status === 403 && result.code === 'step-up-required' && Date.now() < until) {
        timer = setTimeout(() => void finish(enrolmentRef, verify, until), 1500);
        return;
      }
      if (!response.ok || (verify ? result.cleared !== true : result.revoked !== true)) {
        status.textContent = failure;
        return;
      }
      list.replaceChildren();
      status.textContent = verify ? (fr ? 'Poste vérifié.' : 'Workstation verified.')
        : (fr ? 'Accès révoqué.' : 'Access revoked.');
    } catch { if (!signal.aborted) status.textContent = failure; }
  }

  async function workspace(device: Workstation, card: HTMLElement) {
    const { enrolmentRef } = device;
    const post = async (fields = {}) => {
      const body = new URLSearchParams({ enrolmentRef, ...fields });
      const reply = await send(api + 'workspace', { ...request, body });
      if (!reply.ok) throw new Error();
      return reply.json();
    };
    for (const button of buttons) button.disabled = true;
    status.textContent = fr ? 'Chargement…' : 'Loading…';
    try {
      const { proposal, targets } = await post();
      if (signal.aborted) return;
      if (!proposal) {
        status.textContent = fr ? 'Aucune demande en attente.' : 'No pending request.';
        return;
      }
      const { requestId, localWorkspaceId } = proposal;
      list.replaceChildren(card);
      card.querySelectorAll('form,button').forEach(el => el.remove());
      status.textContent = fr ? 'Compare cet identifiant avec celui du poste.' : 'Compare this ID with the one on the workstation.';
      const id = doc.createElement('p');
      id.textContent = localWorkspaceId;
      card.append(id);
      const select = doc.createElement('select');
      select.setAttribute('aria-label', fr ? 'Workspace existant' : 'Existing workspace');
      for (const target of targets) {
        select.append(Object.assign(doc.createElement('option'), { textContent: target, value: target }));
      }
      let pending = false;
      async function decide(decision: 'create' | 'link' | 'cancel') {
        if (pending) return;
        pending = true;
        card.querySelectorAll('button,select').forEach(el => el.setAttribute('disabled', ''));
        const workspaceId = select.value;
        try {
          const result = await post({ requestId, localWorkspaceId, decision,
            ...(decision === 'link' ? { workspaceId } : {}) });
          if (signal.aborted) return;
          if (result.localWorkspaceId !== localWorkspaceId || result.decision !== decision ||
              (decision === 'link' && result.workspaceId !== workspaceId) ||
              (decision !== 'cancel' && !result.bindingId)) throw new Error();
          list.replaceChildren();
          status.textContent = decision === 'cancel' ? (fr ? 'Demande annulée.' : 'Request cancelled.')
            : (fr ? 'Workspace relié.' : 'Workspace linked.');
        } catch { if (!signal.aborted) status.textContent = failure; }
      }
      action(card, fr ? 'Créer un workspace' : 'Create workspace', () => void decide('create'));
      if (targets.length) {
        card.append(select);
        action(card, fr ? 'Relier le workspace' : 'Link workspace', () => void decide('link'));
      }
      action(card, fr ? 'Annuler la demande' : 'Cancel request', () => void decide('cancel'));
    } catch { if (!signal.aborted) status.textContent = failure; }
  }

  function add(device: Workstation) {
    const { enrolmentRef, deviceName, fingerprint, challengeId, clientMeta } = device;
    const card = doc.createElement('article');
    const heading = doc.createElement('h3');
    heading.textContent = deviceName;
    const key = doc.createElement('code');
    key.textContent = fingerprint;
    card.append(heading, key);
    function offer(verify: boolean, label: string) {
      const form = Object.assign(doc.createElement('form'), {
        method: 'post', target: '_blank', rel: 'noopener', action: api + (verify ? 'start-verify' : 'start-revoke'),
      });
      const hidden = (name: string, value: string) =>
        Object.assign(doc.createElement('input'), { type: 'hidden', name, value });
      form.append(hidden('enrolmentRef', enrolmentRef));
      if (verify && challengeId) form.append(hidden('challengeId', challengeId));
      const button = doc.createElement('button');
      button.className = 'st-button st-button--md st-button--' + (verify ? 'primary' : 'danger');
      button.textContent = label;
      buttons.push(button);
      form.append(button);
      form.onsubmit = event => {
        if (button.disabled || event.submitter !== button) return event.preventDefault();
        for (const other of buttons) other.disabled = true;
        status.textContent = fr ? 'Utilise ta clé d’accès dans le nouvel onglet.' : 'Use your passkey in the new tab.';
        timer = setTimeout(() => void finish(enrolmentRef, verify, Date.now() + 300000), 1500);
      };
      card.append(form);
    }
    if (challengeId && clientMeta) {
      const details = doc.createElement('p');
      details.textContent = (fr ? 'Activité à vérifier' : 'Review activity') + ' · ' +
        [clientMeta.clientVersion, clientMeta.platform, clientMeta.arch].join(' / ');
      card.append(details);
      offer(true, fr ? 'Je reconnais cette activité' : 'I recognize this activity');
    }
    if (device.workspacePending && !challengeId) {
      buttons.push(action(card, fr ? 'Examiner le workspace' : 'Review workspace', () => void workspace(device, card)));
    }
    offer(false, fr ? 'Révoquer ce poste' : 'Revoke this workstation');
    list.append(card);
  }

  void send(api + 'workstations', request).then(async response => {
    if (!response.ok) throw new Error();
    const rows: Workstation[] = await response.json();
    if (signal.aborted) return;
    status.textContent = rows.length ? '' : fr ? 'Aucun poste inscrit.' : 'No enrolled workstations.';
    rows.forEach(add);
  }).catch(() => { if (!signal.aborted) status.textContent = failure; });
  return { dispose };
}
