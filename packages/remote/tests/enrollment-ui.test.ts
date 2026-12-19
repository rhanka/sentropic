import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';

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
    const submit = () => code.form!.dispatchEvent(new window.Event('submit', { cancelable: true }));
    code.value = 'BBBBBBBBBB';
    submit();
    await settle();
    assert.match(root.textContent!, /Check the code/u);
    code.value = 'abcd234567';
    submit();
    await settle();
    if (decision === 'expired') {
      assert.match(root.textContent!, /Request expired/u);
      assert.equal(root.querySelector('form'), null);
      return;
    }
    assert.match(root.textContent!, /<img src=x>.*https:\/\/remote.example.*ABCD-EFGH-IJKL-MNOP/u);
    assert.equal(root.querySelector('img[src=x], [style], style, script, [onclick], [onsubmit]'), null);
    const language = root.querySelector('select')!;
    language.value = 'fr';
    language.dispatchEvent(new window.Event('change'));
    assert.match(root.textContent!, /Remote pour ce poste uniquement/u);
    assert.match(root.textContent!, /Empreinte de la clé/u);
    const submitter = button(root, decision === 'deny' ? 'Refuser avec une clé d’accès' : 'Approuver avec une clé d’accès');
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
      assert.equal(root.querySelector('form input'), null);
    }
  });
}

test('only one workstation and one verification challenge leave the account dialog', async t => {
  const { window, root, connect } = browserFixture();
  const fetchImpl: typeof fetch = async (url, init) => {
    if (url === '/auth/session') return Response.json({
      userId: 'owner', email: 'owner@example.test', tenantId: 'sentropic', expiresAt: Date.now() + 300000,
    });
    assert.equal(url, '/api/v1/enrollment/workstations');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'same-origin');
    return Response.json([
      { enrolmentRef: 'er_one', deviceName: '<img src=x>', fingerprint: 'ABCD', challengeId: 'current',
        clientMeta: { clientVersion: '1.0', platform: 'linux', arch: 'arm64' } },
      { enrolmentRef: 'er_two', deviceName: 'Second device', fingerprint: 'EFGH' },
    ]);
  };
  const shell = await bootstrapRemoteShell(root, { fetchImpl, connect });
  t.after(async () => { shell.dispose(); await window.happyDOM.close(); });
  const language = root.querySelector('select')!;
  language.value = 'fr';
  language.dispatchEvent(new window.Event('change'));
  button(root, 'Postes').click();
  await settle();
  const dialog = root.querySelector('dialog')!;
  assert.match(dialog.textContent!, /<img src=x>.*ABCD.*linux.*arm64.*Second device.*EFGH/u);
  assert.equal(dialog.querySelector('img,script,[style]'), null);
  const forms = Array.from(dialog.querySelectorAll('form'));
  assert.deepEqual(forms.map(f => new URL(f.action).pathname.split('/').pop()),
    ['start-verify', 'start-revoke', 'start-revoke']);
  assert.deepEqual(forms.map(f => [...f.querySelectorAll('input')].map(input => input.value)),
    [['er_one', 'current'], ['er_one'], ['er_two']]);
  const submitter = button(root, 'Je reconnais cette activité');
  forms[0].addEventListener('submit', event => event.preventDefault());
  forms[0].dispatchEvent(new window.SubmitEvent('submit', { submitter, cancelable: true }));
  assert.ok(forms.every(f => f.querySelector('button')?.disabled));
  button(root, 'Fermer').click();
  assert.equal(root.querySelector('dialog'), null);
});
