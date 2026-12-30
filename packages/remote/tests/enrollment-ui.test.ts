import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import { browserFixture, button, speak } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';

for (const decision of ['approve', 'deny', 'expired', 'missing proof']) {
  test('owner reviews the workstation in the shell – ' + decision, async t => {
    const { window, root, sockets, connect } = browserFixture();
    window.happyDOM.setURL('https://remote.example/enrolment/approve?ceremonyRef=cerem_test');
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      if (url === '/auth/session') return Response.json({
        userId: 'owner', email: 'owner@example.test', tenantId: 'sentropic', expiresAt: Date.now() + 300000,
      });
      calls.push(String(url));
      assert.equal(init?.method, 'POST');
      assert.equal(init?.credentials, 'same-origin');
      assert.equal((init?.body as URLSearchParams).get('ceremonyRef'), 'cerem_test');
      if ((init?.body as URLSearchParams).get('code') !== 'ABCD234567') {
        return Response.json({ code: 'ceremony-code-invalid' }, { status: 403 });
      }
      if (decision === 'expired') return Response.json({}, { status: 410 });
      if (String(url).endsWith('/view')) return Response.json({
        deviceName: '<img src=x>', publicOrigin: 'https://remote.example', fingerprint: 'ABCD-EFGH-IJKL-MNOP',
        usages: ['sessions.observe', 'sessions.operate'],
      });
      assert.deepEqual((init?.body as URLSearchParams).getAll('service'), decision === 'deny' ? [] : ['remote']);
      if (decision === 'missing proof') return Response.json({ code: 'step-up-required' }, { status: 403 });
      return Response.json({ status: decision === 'approve' ? 'approved' : 'denied' });
    };
    const shell = await bootstrapRemoteShell(root, { fetchImpl, connect });
    t.after(async () => { shell.dispose(); await window.happyDOM.close(); });
    assert.equal(sockets.length, 0);
    assert.match(root.textContent!, /Enroll this workstation/u);
    const code = root.querySelector<HTMLInputElement>('#workstation-code')!;
    assert.equal(code.pattern, '[A-Z2-7]{10}');
    assert.equal(new RegExp(`^(?:${code.pattern})$`, 'u').test('abcd234567'), false);
    const submit = () => code.form!.dispatchEvent(new window.Event('submit', { cancelable: true }));
    code.value = 'BBBBBBBBBB';
    submit();
    await settle();
    assert.match(root.textContent!, /Check the code/u);
    code.value = 'ABCD234567';
    submit();
    await settle();
    if (decision === 'expired') {
      assert.match(root.textContent!, /Request expired/u);
      assert.equal(root.querySelector('form') === null, true);
      return;
    }
    assert.match(root.textContent!, /<img src=x>.*https:\/\/remote\.example.*ABCD-EFGH-IJKL-MNOP.*View and control/u);
    assert.match(root.textContent!, /view and control sessions you choose to share/u);
    // The key that sent the code must not approve: the focus waits on what is to be compared.
    const focused = window.document.activeElement as unknown as HTMLElement;
    assert.equal(focused.textContent, 'ABCD-EFGH-IJKL-MNOP');
    same(focused.closest('form, button, a'), null, 'Enter does nothing there');
    const decisionForm = root.querySelector<HTMLElement>('.remote-enrollment form.st-filterBar')!;
    assert.deepEqual([...decisionForm.querySelectorAll('button')].map(button => button.textContent), ['Confirm', 'Cancel']);
    assert.ok(focused.compareDocumentPosition(button(decisionForm, 'Confirm')) & window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.deepEqual(calls.filter((url) => !url.endsWith('/view')), []);
    assert.equal(root.querySelector('img[src=x], [style], style, script, [onclick], [onsubmit]') === null, true);
    speak(root, 'fr');
    assert.match(root.textContent!, /Remote pour ce poste uniquement/u);
    assert.match(root.textContent!, /Empreinte de la clé/u);
    assert.match(root.textContent!, /Voir et contrôler/u);
    assert.match(root.textContent!, /voir et contrôler les sessions que tu choisis de partager/u);
    const submitter = button(decisionForm, decision === 'deny' ? 'Annuler' : 'Valider');
    const form = submitter.form!;
    form.addEventListener('submit', e => e.preventDefault());
    form.dispatchEvent(new window.SubmitEvent('submit', { submitter, cancelable: true }));
    await settle();
    const action = decision === 'deny' ? 'deny' : 'approve';
    assert.equal(new URL(form.action).pathname, '/api/v1/enrollment/start-' + action);
    assert.equal(calls.at(-1), '/api/v1/enrollment/' + action);
    if (decision === 'missing proof') {
      assert.match(root.textContent!, /Termine l’authentification/u);
      assert.equal(submitter.disabled, true);
    } else {
      assert.match(root.textContent!, decision === 'deny' ? /Demande refusée/u : /Poste inscrit/u);
      assert.equal(root.querySelector('form input') === null, true);
    }
  });
}

test('approval view fails closed when requested usages are missing', async t => {
  const { window, root, connect } = browserFixture();
  window.happyDOM.setURL('https://remote.example/enrolment/approve?ceremonyRef=cerem_test');
  const fetchImpl: typeof fetch = async url => {
    if (url === '/auth/session') return Response.json({
      userId: 'owner', email: 'owner@example.test', tenantId: 'sentropic', expiresAt: Date.now() + 300000,
    });
    return Response.json({ deviceName: 'desk', publicOrigin: 'https://remote.example', fingerprint: 'ABCD-EFGH-IJKL-MNOP' });
  };
  const shell = await bootstrapRemoteShell(root, { fetchImpl, connect });
  t.after(async () => { shell.dispose(); await window.happyDOM.close(); });
  const code = root.querySelector<HTMLInputElement>('#workstation-code')!;
  code.value = 'ABCD234567';
  code.form!.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  assert.match(root.textContent!, /Request failed/u);
  assert.equal(root.querySelector('.st-empty-state button[class*="danger"]') === null, true);
  assert.equal(root.querySelector('#workstation-code') !== null, true);
});
