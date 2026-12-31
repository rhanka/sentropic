import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

function mockExtension() {
  Object.defineProperty(navigator, 'language', { value: 'en-US' });
  const messages = [];
  const sessions = [];
  const approval = { address: 'https://fixture.invalid/', tabId: 7, documentId: 'test', addressless: true,
    firstQuestion: 'Owner-approved question' };
  let draft;
  let follow;
  let receive;
  const chrome = window.chrome ?? {};
  chrome.tabs = { query: async () => [{ id: 7, active: true }] };
  chrome.runtime = {
    async sendMessage(request) {
      messages.push(request);
      let value;
      switch (request.action) {
        case 'list': value = sessions; break;
        case 'identify': value = approval; break;
        case 'add':
          value = { ...request.fields, id: 'saved' };
          sessions.push(value);
          break;
        case 'unconfirmed': value = draft?.inputId; break;
        case 'send':
          if (messages.filter(message => message.action === 'send').length === 1) {
            draft = request;
            value = { disposition: 'uncertain', inputId: request.inputId };
          } else value = { disposition: 'applied', inputId: request.inputId, turnKey: 'new-question' };
          break;
        case 'resolve-send':
          value = request.sent ? undefined : draft.text;
          draft = undefined;
          break;
        case 'stop':
          receive({ type: 'refused', data: { reason: 'stopped' } });
          value = await new Promise(resolve => { window.finishStop = () => resolve('stopped'); });
          break;
      }
      return { ok: true, value };
    },
    connect() {
      return {
        onMessage: { addListener(listener) { receive = listener; } },
        onDisconnect: { addListener() {} },
        disconnect() {},
        postMessage(request) {
          follow = request;
          receive({ type: 'content_delta', data: { delta: 'Streamed answer' } });
        },
      };
    },
  };
  window.chrome = chrome;
  window.checked = () => ({ messages, follow });
}

test('panel binds an approved question, recovers an uncertain draft and follows only an explicit second send', async () => {
  const result = await onPage('<main><div id="bar"></div><div id="sessions"></div><div id="detail"></div></main>',
    ['panel/sessions', 'panel/session'], async () => {
      const get = id => document.getElementById(id);
      const find = caption => [...document.querySelectorAll('button')].find(button => button.textContent === caption);
      const tick = () => new Promise(resolve => setTimeout(resolve, 0));
      fixture.showSessions(get('sessions'), fixture.sessionPanel(get('detail'), get('bar'), () => {}));
      const stopBeforeSelection = find('Stop').disabled && !find('Stop').hidden;
      await tick();
      find('Add chat').click();
      await tick();
      const beforeApproval = window.checked().messages.filter(message => message.action === 'add').length;
      const questionVisible = get('sessions').textContent.includes('Owner-approved question');
      const [name, account] = get('sessions').querySelectorAll('input');
      name.value = 'Example';
      account.value = 'Owner';
      find('Confirm').click();
      await tick();
      const draft = get('detail').querySelector('textarea');
      draft.value = 'An explicit message';
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      find('Send').click();
      await tick();
      const held = find('Send').disabled && !find('No').parentElement.hidden && !draft.value;
      find('No').click();
      await tick();
      const recovered = draft.value;
      const sendsAfterNo = window.checked().messages.filter(message => message.action === 'send').length;
      find('Send').click();
      await tick();
      find('Stop').click();
      await tick();
      const prematureStop = get('bar').textContent.includes('Stopped.');
      window.finishStop();
      await tick();
      return { ...window.checked(), stopBeforeSelection, beforeApproval, questionVisible, held, recovered,
        sendsAfterNo, prematureStop, streamed: get('detail').textContent.includes('Streamed answer'),
        stopped: get('bar').textContent.includes('Stopped.') };
    }, mockExtension);
  assert.ok(result.stopBeforeSelection && result.questionVisible && result.held);
  assert.equal(result.beforeApproval, 0);
  assert.equal(result.messages.find(message => message.action === 'add').approval.firstQuestion, 'Owner-approved question');
  assert.equal(result.recovered, 'An explicit message');
  assert.equal(result.sendsAfterNo, 1);
  const sends = result.messages.filter(message => message.action === 'send');
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0].inputId, sends[1].inputId);
  assert.deepEqual(JSON.parse(JSON.stringify(result.follow)), { id: 'saved', cursor: 'new-question' });
  assert.equal(result.prematureStop, false);
  assert.ok(result.streamed && result.stopped);
});

test('confirmation is text only, with Valider on the left and focus on Annuler in French', async () => {
  for (const [locale, validate, cancel] of [['fr-FR', 'Valider', 'Annuler'], ['en-US', 'Confirm', 'Cancel']]) {
    const result = await onPage(`<main lang="${locale}"></main>`, ['panel/confirm', 'panel/text'], () => {
      fixture.confirmAction('Synthetic confirmation', () => {});
      const buttons = [...document.querySelectorAll('dialog button')];
      return JSON.stringify({
        buttons: buttons.map(button => [button.textContent, button.children.length]),
        focused: document.activeElement.textContent,
        teaching: fixture.text.p1.teachingLabels.confirm,
      });
    }, () => {
      Object.defineProperty(navigator, 'language', { value: document.querySelector('main').lang });
      HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    });
    assert.deepEqual(JSON.parse(result), { buttons: [[validate, 0], [cancel, 0]], focused: cancel, teaching: validate });
  }
});

test('the panel says finished only after it displays the matching saved answer', async () => {
  const result = await onPage('<main><div id="bar"></div><div id="detail"></div></main>', ['panel/session'], async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    fixture.sessionPanel(document.querySelector('#detail'), document.querySelector('#bar'), () => {})({ id: 'saved' });
    await tick();
    [...document.querySelectorAll('button')].find(button => button.textContent === 'Suivre').click();
    await tick();
    window.emit({ type: 'content_replace', data: { text: 'La réponse finale.', turnKey: 'answer' } });
    window.emit({ type: 'done', data: { metadata: { state: 'complete', turnKey: 'answer' } } });
    const status = document.querySelector('#bar [role="status"]');
    const before = status.textContent;
    window.disconnect();
    await tick();
    const during = status.textContent;
    window.save({ cursor: 'question', turns: [{ key: 'answer', role: 'assistant', state: 'complete', text: 'La réponse finale.' }] });
    await tick();
    return [before, during, status.textContent, document.querySelector('article pre')?.textContent];
  }, () => {
    Object.defineProperty(navigator, 'language', { value: 'fr-FR' });
    let reads = 0;
    window.chrome = { tabs: {}, runtime: {
      async sendMessage({ action }) {
        if (action === 'cached' && reads++) return { ok: true, value: await new Promise(resolve => { window.save = resolve; }) };
        return { ok: true, value: action === 'read' ? { turns: [], cursor: 'question' } : undefined };
      },
      connect: () => ({ postMessage() {}, onMessage: { addListener(listener) { window.emit = listener; } },
        onDisconnect: { addListener(listener) { window.disconnect = listener; } } }),
    } };
  });
  assert.deepEqual(Array.from(result), ['Suivi…', 'Suivi…', 'Terminée.', 'La réponse finale.']);
});

test('an unlinked conversation can be relinked or removed without sending', async () => {
  const result = await onPage('<main><div id="bar"></div><div id="detail"></div></main>',
    ['panel/sessions', 'panel/session'], async () => {
      const find = caption => [...document.querySelectorAll('button')].find(button => button.textContent === caption);
      const tick = () => new Promise(resolve => setTimeout(resolve, 0));
      fixture.showSessions(document.querySelector('main'),
        fixture.sessionPanel(document.querySelector('#detail'), document.querySelector('#bar'), () => {}));
      await tick();
      assertSentence();
      find('Relier').click();
      await tick();
      const openDialog = () => [...document.querySelectorAll('dialog[open]')].at(-1);
      const relink = openDialog();
      const preview = [...relink.querySelectorAll('p, pre')].map(node => node.textContent);
      if (window.actions.includes('rebind')) throw Error('Relink requires confirmation');
      relink.querySelector('button:last-child').click();
      await tick();
      window.missing = true;
      find('Relier').click();
      await tick();
      const refusal = [...openDialog().querySelectorAll('p, button')].map(node => node.textContent);
      openDialog().querySelector('button').click();
      await tick();
      window.missing = false;
      find('Relier').click();
      await tick();
      openDialog().querySelector('button').click();
      await tick();
      find('Retirer').click();
      const dialog = openDialog();
      const confirmation = [dialog.querySelector('p').textContent, ...[...dialog.querySelectorAll('button')].map(button => button.textContent)];
      const focus = document.activeElement.textContent;
      dialog.querySelector('button:last-child').click();
      await tick();
      find('Retirer').click();
      openDialog().querySelector('button').click();
      await tick();
      return JSON.stringify({ preview, refusal, confirmation, focus, actions: window.actions, visible: !!find('Envoyer') });

      function assertSentence() {
        if (!document.body.textContent.includes('Cette conversation n’est plus reliée.')) throw Error('Missing relink message');
      }
    }, () => {
      Object.defineProperty(navigator, 'language', { value: 'fr-FR' });
      if (!HTMLDialogElement.prototype.showModal) {
        HTMLDialogElement.prototype.showModal = function () { this.open = true; };
        HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
      }
      const record = { id: 'saved', provider: 'copilot-web', name: 'Example', account: 'Test', accountKind: 'personal' };
      let records = [record];
      window.actions = [];
      window.chrome = { tabs: { query: async () => [{ id: 7, active: true }] }, runtime: { async sendMessage({ action }) {
        if (['rebind', 'send', 'remove'].includes(action)) window.actions.push(action);
        if (action === 'remove') records = [];
        if (action === 'preview-relink') return { ok: true, value: window.missing ? { reason: 'relink_answer_missing' }
          : { name: record.name, savedAnswer: 'Réponse initiale', tabAnswer: 'Réponse suivante' } };
        return { ok: true, value: action === 'list' ? records : action === 'binding-lost' ? true : undefined };
      } } };
    });
  assert.deepEqual(JSON.parse(result), { preview: ['Relier « Example » ?', 'Réponse initiale', 'Réponse suivante'],
    refusal: ['La réponse enregistrée ne figure pas dans cet onglet.', 'Annuler'],
    confirmation: ['Retirer cette conversation, ses règles et leurs propositions ?', 'Valider', 'Annuler'],
    focus: 'Annuler', actions: ['rebind', 'remove'], visible: false });
});
