import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversations, exerciseSite, fixtureState } from './candidate-conversation.mjs';
import { advanceQuietTime, button, runCandidate, stopWorker, visible } from './candidate-fixture.mjs';
import { sites } from './pages/candidate.mjs';

const comment = 'Expliquez les heures d’ouverture.';
const commentPreview = `Commentaires sur la page\n\nPage entière\n${comment}`;
const approve = panel => button(panel.getByRole('dialog'), 'Valider').click();

async function singleNewMessage(site, before) {
  await site.waitForFunction(count => window.synthetic.state().messages.length > count, before.messages.length, { polling: 25 });
  const after = await fixtureState(site);
  const sent = after.messages.at(-1);
  assert.deepEqual(after.messages, [...before.messages, sent]);
  assert.deepEqual(after.questions, [...before.questions, sent]);
  return sent;
}

async function sendOfflineComment(panel, { id, site }) {
  await button(panel, 'Ouvrir l’exemple').click();
  const comments = panel.locator('section').filter({ has: button(panel, 'Ajouter commentaire') }).last();
  await comments.getByLabel('Commentaire', { exact: true }).fill(comment);
  await button(comments, 'Ajouter commentaire').click();
  await visible(comments, commentPreview);
  assert.equal(await comments.locator('pre').textContent(), commentPreview);
  await comments.getByLabel('Destination', { exact: true }).selectOption(id);
  const before = await fixtureState(site);
  await button(comments, 'Envoyer').click();
  await approve(panel);
  assert.equal(await singleNewMessage(site, before), commentPreview);
  await visible(comments, 'Envoyé.');
  await site.evaluate(() => window.synthetic.finish('Commentaire reçu.'));
}

async function approveRule(context, panel, openPanel, worker, source, destination) {
  const original = await fixtureState(destination.site);
  await panel.getByText('Règles', { exact: true }).click();
  const rules = panel.locator('details');
  await rules.getByLabel('Source', { exact: true }).selectOption(source.id);
  await rules.getByLabel('Destination', { exact: true }).selectOption(destination.id);
  assert.equal(await rules.getByLabel('Mode', { exact: true }).inputValue(), 'ask');
  await button(rules, 'Ajouter règle').click();
  await approve(panel);
  const rule = rules.locator('section').filter({ hasText: 'Essai ChatGPT' });
  const tag = (await rule.locator('pre').first().innerText()).match(/\[\[h2a:v1:question ref=[a-z0-9-]+\]\]/)?.[0];
  assert.ok(tag, 'The rule advertises its question tag');

  await conversations(panel).selectOption(source.id);
  await source.site.evaluate(() => window.synthetic.begin('Question pour la règle.'));
  await button(panel, 'Suivre').click();
  await visible(panel, 'Réponse en cours.');
  await panel.waitForFunction(async id => {
    const reply = await chrome.runtime.sendMessage({ type: 'web-sessions:panel', action: 'cached', id });
    const turn = reply?.value?.turns.at(-1);
    return turn?.text === 'Réponse en cours.' && turn.state === 'running';
  }, source.id, { polling: 25 });
  await panel.close();
  const { internals, status } = await stopWorker(context, worker.url());
  const proposal = 'Vérifie le programme.';
  const answer = `Transmission proposée.\n${tag} ${proposal} [[/h2a]]`;
  await source.site.evaluate(text => window.synthetic.continueAnswer(text), 'La réponse reprend.');
  await visible(status, 'RUNNING');
  await source.site.evaluate(text => window.synthetic.finish(text), answer);
  await advanceQuietTime(source.site);
  panel = await openPanel();
  await conversations(panel).selectOption(source.id);
  await panel.locator('article').getByText(answer, { exact: true }).waitFor();
  await panel.getByText('Règles', { exact: true }).click();
  const recoveredRule = panel.locator('details section').filter({ hasText: 'Essai ChatGPT' });
  await visible(recoveredRule, 'Me demander');
  await visible(recoveredRule, proposal);
  await internals.close();
  assert.deepEqual(await fixtureState(destination.site), original);
  await button(recoveredRule, 'Envoyer').click();
  await approve(panel);
  assert.match(await singleNewMessage(destination.site, original), /Message de la session Essai ChatGPT[\s\S]*Vérifie le programme\.$/);
  await button(recoveredRule, 'Envoyer').waitFor({ state: 'hidden' });
  return panel;
}

test('candidate runs the five conversations, offline comments and an approval rule in full Chromium', async () => {
  await runCandidate(async (context, panel, openPanel, worker) => {
    await visible(panel, 'Aucun site activé');
    const sessions = {};
    for (const site of sites) {
      try { sessions[site.name] = await exerciseSite(context, panel, worker, site); }
      catch (error) { throw Error(`Conversation for ${site.name} failed: ${error.message}`, { cause: error }); }
    }
    await sendOfflineComment(panel, sessions.Vibe);
    panel = await approveRule(context, panel, openPanel, worker, sessions.ChatGPT, sessions.Claude);

    await sessions.Gemini.site.evaluate(() => window.synthetic.begin('Question pour l’arrêt général.'));
    await button(panel, 'Tout arrêter').click();
    await visible(panel, 'Arrêté.');
    await button(panel, 'Reprendre règles').waitFor();
    for (const name of ['Claude', 'Gemini']) {
      const state = await fixtureState(sessions[name].site);
      assert.equal(state.running, false);
      assert.equal(state.stops, 2, `${name} received its second native Stop`);
    }
    for (const [name, { site }] of Object.entries(sessions)) {
      assert.equal((await fixtureState(site)).messages.length, ['Claude', 'Vibe'].includes(name) ? 2 : 1, name);
    }

    await panel.close();
    const reopened = await openPanel();
    for (const { id } of Object.values(sessions)) {
      await conversations(reopened).locator(`option[value="${id}"]`).waitFor({ state: 'attached' });
    }
    await button(reopened, 'Ouvrir l’exemple').click();
    await visible(reopened, commentPreview);
    // Reopening the disclosure sets up the check for the persisted pause state.
    await reopened.locator('details').evaluate(details => { details.open = true; });
    await reopened.locator('details[open]').waitFor();
    await button(reopened, 'Reprendre règles').waitFor();
    const stored = await reopened.evaluate(() => chrome.storage.local.get(['grants', 'recipes', 'drive']));
    assert.deepEqual(Object.keys(stored.grants).sort(), sites.map(site => new URL(site.address).origin + '/*').sort());
    assert.equal(Object.keys(stored.recipes).length, 3);
    assert.equal(stored.drive.rules.length, 1);
    assert.equal(stored.drive.proposals.filter(proposal => proposal.phase === 'sent').length, 1);
  });
});
