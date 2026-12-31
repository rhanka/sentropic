import assert from 'node:assert/strict';
import { activateWithSiteInFront, advanceQuietTime, button, clickWithSiteInFront, installFixtureClock, teachControls, visible } from './candidate-fixture.mjs';

export const conversations = panel => panel.getByLabel('Conversations', { exact: true });
export const fixtureState = site => site.evaluate(() => window.synthetic.state());

export async function finishAnswer(panel, site, text) {
  await site.evaluate(answer => window.synthetic.finish(answer), text);
  await visible(panel, text);
  await advanceQuietTime(site);
  await visible(panel, 'Terminée.');
  await panel.locator('article').getByText(text, { exact: true }).waitFor();
}

async function relinkCopilot(panel, site, worker) {
  const before = await fixtureState(site);
  await site.reload();
  await installFixtureClock(worker, site.url());
  await visible(panel, 'Cette conversation n’est plus reliée.');
  await site.bringToFront();
  const relink = button(panel, 'Relier');
  const dialog = panel.getByRole('dialog');
  await clickWithSiteInFront(relink, panel);
  await dialog.waitFor();
  await visible(dialog, 'Relier « Essai Copilot » ?');
  assert.deepEqual(await dialog.locator('pre').allTextContents(), ['Réponse initiale Copilot.', 'Réponse initiale Copilot.']);
  await clickWithSiteInFront(button(dialog, 'Annuler'), panel);
  await dialog.waitFor({ state: 'hidden' });
  await site.bringToFront();
  await clickWithSiteInFront(relink, panel);
  await clickWithSiteInFront(button(dialog, 'Valider'), panel);
  await relink.waitFor({ state: 'hidden' });
  assert.deepEqual(await fixtureState(site), before);
  await panel.bringToFront();
}

export async function exerciseSite(context, panel, worker, config) {
  const site = await context.newPage();
  await site.goto(config.address);
  await site.bringToFront();
  await activateWithSiteInFront(panel, `Activer ${config.name}`);
  await visible(panel, 'Site activé');
  await installFixtureClock(worker, config.address);
  if (config.teach) {
    const cdp = await context.newCDPSession(site);
    try { await teachControls(panel, site, cdp, config); } finally { await cdp.detach(); }
  }

  await site.bringToFront();
  await activateWithSiteInFront(panel, 'Ajouter conversation');
  await panel.getByLabel('Nom', { exact: true }).waitFor();
  // The test opens the panel as a separate tab. The site only needs focus until identification.
  await panel.bringToFront();
  await panel.getByLabel('Nom', { exact: true }).fill(`Essai ${config.name}`);
  await panel.getByLabel('Nom du compte', { exact: true }).fill('Synthétique');
  await panel.getByLabel('Type de compte', { exact: true }).selectOption('personal');
  await button(panel, 'Valider').click();
  await conversations(panel).locator('option:checked').filter({ hasText: `Essai ${config.name}` }).waitFor({ state: 'attached' });
  await button(panel, 'Lire').click();
  await visible(panel, `Réponse initiale ${config.name}.`);
  const id = await conversations(panel).inputValue();
  assert.ok(id, `Selected conversation for ${config.name}`);
  if (config.name === 'Copilot') await relinkCopilot(panel, site, worker);

  const prompt = `Question de test ${config.name}.`;
  await panel.getByLabel('Message', { exact: true }).fill(prompt);
  await button(panel, 'Envoyer').click();
  await visible(panel, 'Réponse en cours.');
  await finishAnswer(panel, site, `Réponse complète ${config.name}.`);
  const first = await fixtureState(site);
  assert.deepEqual(first.messages, [prompt]);
  assert.deepEqual(first.questions, [`Question initiale ${config.name}.`, prompt]);

  // The synthetic page starts the next answer so the panel has sent just one question.
  const longQuestion = `Question longue ${config.name}.`;
  await site.evaluate(question => window.synthetic.begin(question, 'Réponse longue en cours.'), longQuestion);
  await button(panel, 'Suivre').click();
  await visible(panel, 'Réponse longue en cours.');
  await button(panel, 'Arrêter').click();
  await visible(panel, 'Arrêté.');
  const stopped = await fixtureState(site);
  assert.equal(stopped.stops, 1);
  assert.equal(stopped.running, false);
  await button(panel, 'Reprendre').click();
  await visible(panel, 'Suivi…');
  await site.evaluate(() => window.synthetic.continueAnswer('Suite de la réponse.'));
  await visible(panel, 'Suite de la réponse.');
  await finishAnswer(panel, site, `Réponse reprise ${config.name}.`);
  const resumed = await fixtureState(site);
  assert.deepEqual(resumed.messages, [prompt]);
  assert.deepEqual(resumed.questions, [`Question initiale ${config.name}.`, prompt, longQuestion]);
  return { site, id };
}
