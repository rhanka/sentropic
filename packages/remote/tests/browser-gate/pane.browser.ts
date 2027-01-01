import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Locator, Page } from 'playwright';
import { messages, paneSignLabels } from '../../src/ui/i18n/messages.ts';
import { words } from '../../src/ui/chat/words.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape } from '../fixtures/ui/tape.ts';
import { engineeringPane, signPane } from './pane-fixture.ts';

const screen = { ...PHONE, viewport: { width: 360, height: 640 } };
const phoneCapture = { ...PHONE, viewport: { width: 390, height: 844 } };
for (const width of [390, 1440]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`shows the conductor on its repository at ${width}px in ${theme}`, async t => {
      const { page, live } = await liveBrowser(t, {}, 'fr', theme, width === 390 ? phoneCapture : undefined);
      const repository = 'Lucioles ABC';
      const soloRepository = 'Nuage Quartz';
      const lead = 'Vérifier les capteurs';
      const child = 'Confirmer le seuil';
      const review = 'Relire les mesures';
      const bare = 'Noter les résultats';
      const rival = 'Vérifier le redémarrage';
      const reply = 'Tous les capteurs répondent.';
      const turn = tape('sensors');
      turn.user('Les capteurs sont-ils en ligne ?');
      turn.words(reply);
      turn.done();
      const rows = {
        'fixture-lead': { name: lead, role: 'conductor', cliHost: 'codex', workStatus: 'working' },
        'fixture-child': { name: child, role: 'builder', parentSid: 'fixture-lead', workStatus: 'waiting' },
        'fixture-review': { name: review, role: 'reviewer', parentSid: 'fixture-child', workStatus: 'working' },
        'fixture-bare': { name: bare, cliHost: '', workStatus: 'working' },
        'fixture-rival': { name: rival, role: 'conductor', cliHost: 'muse', workStatus: 'working' },
        'fixture-solo': {
          name: 'Observer les nuages', role: 'conductor', cliHost: 'codex', workStatus: 'waiting',
          workspaceId: 'ws-fixture-cloud', workspaceName: soloRepository,
        },
      };
      await page.addInitScript(({ rows, repository }) => {
        const parse = JSON.parse;
        JSON.parse = (text, reviver) => {
          const frame = parse(text, reviver);
          const sessions = frame?.t === 'cat.snapshot.part' ? frame.rows : frame?.t === 'cat.delta' ? frame.upserts : [];
          for (const row of sessions) Object.assign(row, {
            workspaceName: repository, ...rows[row.sid as keyof typeof rows],
          });
          return frame;
        };
      }, { rows, repository });
      await page.reload();
      const sharesWith = (...others: string[]) => ['fixture-bare', 'fixture-child', 'fixture-review', ...others].sort();
      const desk = await workstation(t, live, sharesWith('fixture-lead', 'fixture-solo'), 'state.active', { workspaceId: 'ws-live' }, turn.events);
      const tree = page.locator('[data-zone=tree]');
      const line = tree.locator('.repo').filter({ hasText: repository });
      const name = line.locator('.group');
      const arrow = line.locator('.disclose');
      const solo = tree.locator('.repo').filter({ hasText: soloRepository });
      const sign = name.locator('.st-chatSessionList__sign');
      const alignment = (row: Locator) => row.locator('.group > svg, .st-agentRow__name').evaluateAll(parts =>
        parts.map(part => part.getBoundingClientRect().left));
      const childRow = tree.getByRole('button', { name: `builder · ${child} · attend ta réponse`, exact: true });
      const reviewRow = tree.getByRole('button', { name: new RegExp(`^reviewer · ${review} · `) });
      const bareRow = tree.getByRole('button', { name: new RegExp(`^${bare} · `) });
      const signOf = (button: Locator) => button.locator('.st-chatSessionList__sign');
      const signX = (button: Locator) => signOf(button).evaluate(node => node.getBoundingClientRect().x);
      const shot = (state: string) => page.screenshot({
        path: `/shots/remote-pane-${width}-${theme}-${state}.png`, animations: 'disabled',
      });

      await childRow.waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      assert.equal(await name.getAttribute('aria-label'), `${repository} · ${lead} · session ouverte`);
      assert.equal(await name.getAttribute('data-tool'), '1');
      await sign.waitFor();
      const glyph = await sign.getAttribute('data-glyph');
      assert.ok(glyph);
      assert.equal(await tree.getByText(lead, { exact: true }).count(), 0);
      await solo.locator('.group[data-lead]').waitFor();
      assert.equal(await solo.locator('.disclose').count(), 0);
      const columns = await alignment(line);
      assert.equal(columns.length, 2);
      assert.deepEqual(await alignment(solo), columns, 'folders and names share the same columns');
      await reviewRow.waitFor();
      await bareRow.waitFor();
      for (const [button, role] of [[childRow, 'builder'], [reviewRow, 'reviewer']] as const) {
        assert.equal(await button.locator('.st-agentRow__role').innerText(), role);
      }
      assert.equal(await bareRow.locator('.st-agentRow__role').isVisible(), false);
      assert.equal(await childRow.locator('.st-agentRow__count').isVisible(), true);
      assert.equal(await bareRow.locator('.st-agentRow__count').count(), 0);
      assert.ok(await childRow.getAttribute('data-tool'));
      assert.equal(await bareRow.getAttribute('data-tool'), null);
      const column = await signX(name);
      assert.deepEqual(await Promise.all([childRow, reviewRow, bareRow, solo.locator('.group')].map(signX)),
        [column, column, column, column]);
      const chevron = (button: Locator) => button.evaluate(node => {
        const style = getComputedStyle(node, '::before');
        return [style.content, style.width, style.height, style.borderBlockStart, style.borderInlineEnd, style.opacity, style.transform];
      });
      const childArrow = childRow.locator('xpath=..').locator('.st-agentRow__toggle');
      const sharedArrow = tree.locator('.groupLine:not(.repo) > .disclose');
      const drawing = await chevron(arrow);
      assert.equal(drawing[0], '""');
      assert.deepEqual(await chevron(childArrow), drawing);
      assert.deepEqual(await chevron(sharedArrow), drawing);
      if (width === 390) {
        const [nameBox, arrowBox] = await Promise.all([name.boundingBox(), arrow.boundingBox()]);
        assert.ok(nameBox && arrowBox);
        assert.deepEqual([arrowBox.width, arrowBox.height, nameBox.height], [44, 44, 44]);
        assert.ok(nameBox.width >= 44);
        assert.equal(nameBox.x, arrowBox.x + arrowBox.width);
        const contentRight = await line.evaluate(row =>
          row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight));
        assert.equal(nameBox.x + nameBox.width, contentRight, 'name button fills the rest of the row');
      }
      const waitingColor = await childRow.locator('.st-chatSessionList__sign').evaluate(node => getComputedStyle(node).color);

      await arrow.click();
      await childRow.waitFor({ state: 'detached' });
      assert.equal(await name.getAttribute('data-below'), 'awaiting');
      assert.equal(await name.getAttribute('aria-label'), `${repository} · ${lead} · session ouverte, une session attend ta réponse`);
      assert.equal(await signX(name), column);
      const order = await name.evaluate(node => [
        getComputedStyle(node, '::before').order,
        getComputedStyle(node, '::after').order,
        getComputedStyle(node.querySelector('.st-chatSessionList__sign')!).order,
      ]);
      assert.deepEqual(order, ['1', '2', '4']);
      if (width === 390) {
        assert.equal(repository.length, 12);
        assert.equal(await sign.evaluate(node => getComputedStyle(node, '::before').content), JSON.stringify(glyph));
        const label = name.getByText(repository, { exact: true });
        assert.ok(await label.evaluate(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getBoundingClientRect().right <= node.getBoundingClientRect().right;
        }), 'the whole repository name is visible');
        const [nameBox, labelBox, signBox] = await Promise.all([name.boundingBox(), label.boundingBox(), sign.boundingBox()]);
        assert.ok(nameBox && labelBox && signBox && signBox.width > 0 && signBox.height > 0);
        const marks = await name.evaluate(node => {
          const dot = getComputedStyle(node, '::before');
          const tool = getComputedStyle(node, '::after');
          return { dot: parseFloat(dot.width), tool: parseFloat(tool.width), color: dot.backgroundColor, content: dot.content };
        });
        assert.equal(marks.content, '""');
        assert.ok(marks.dot > 0 && marks.tool > 0);
        assert.equal(marks.color, waitingColor);
        assert.notEqual(marks.color, await sign.evaluate(node => getComputedStyle(node).color));
        assert.ok(labelBox.x + labelBox.width + marks.dot + marks.tool <= signBox.x,
          'the waiting dot and tool have room before the conductor sign');
        assert.ok(signBox.x + signBox.width <= nameBox.x + nameBox.width, 'the conductor sign fits inside the button');
      }
      await shot('folded-waiting');

      await arrow.click();
      await childRow.waitFor();
      assert.equal(desk.all('term.open').length, 0);
      await name.press('Enter');
      assert.equal((await desk.opening()).sid, 'fixture-lead');
      const conversation = page.locator('#conversation');
      await conversation.getByRole('log').getByText(reply, { exact: true }).waitFor();
      desk.files(true);
      await conversation.getByRole('button', { name: messages['chat.files.add'].fr, exact: true }).waitFor();
      assert.equal(await conversation.locator('.settings button').count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Nouvelle', exact: true }).count(), 0);
      const header = page.locator('.remote-name');
      assert.equal(await header.getAttribute('title'), `${repository} · ${lead}`);
      assert.equal(await header.locator('strong').textContent(), repository);
      assert.equal(await header.locator('span').first().textContent(), ` · ${lead}`);
      assert.ok(await header.locator('strong').evaluate(node => Number(getComputedStyle(node).fontWeight) >= 600));
      if (width === 390) {
        await header.evaluate(node => { node.style.maxInlineSize = '175px'; });
        assert.deepEqual(await header.locator(':scope > strong, :scope > span:first-of-type').evaluateAll(parts =>
          parts.map(part => part.scrollWidth > part.clientWidth)), [false, true]);
        await header.evaluate(node => { node.style.removeProperty('max-inline-size'); });
      } else {
        await arrow.click();
        await childRow.waitFor({ state: 'detached' });
      }
      await shot('conductor-open');
      if (width === 390) await page.getByRole('button', { name: messages['pane.navigation'].fr, exact: true }).tap();
      else await arrow.click();
      await childRow.waitFor();
      await shot('with-sessions');

      desk.list(sharesWith('fixture-solo'));
      await line.locator('.group:not([data-tool])').waitFor();
      assert.equal(await name.getAttribute('data-tool'), null);
      assert.equal(await name.getAttribute('aria-label'), `${repository} · Pas de conductor`);
      assert.equal(await signX(name), column);
      await name.press('Enter');
      const panel = page.locator('#main-panel [slot=empty]');
      const heading = panel.getByRole('heading', { name: repository, exact: true });
      await heading.waitFor();
      assert.equal(await heading.evaluate(node => node === document.activeElement), true);
      assert.equal(await heading.evaluate(node => getComputedStyle(node).outlineStyle), 'none');
      await panel.getByText(messages['repository.unknown'].fr, { exact: true }).waitFor();
      await shot('no-conductor');

      desk.list(['fixture-bare']);
      await panel.getByText(messages['repository.roles'].fr, { exact: true }).waitFor();
      await shot('roles-not-given');

      desk.list(sharesWith('fixture-lead', 'fixture-rival'));
      await panel.getByText(messages['repository.disputed'].fr, { exact: true }).waitFor();
      const choices = panel.getByRole('button');
      assert.deepEqual((await choices.allTextContents()).sort(), [lead, rival].sort());
      const [first, second] = await choices.evaluateAll(buttons => buttons.map(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return { x, y, width, height };
      }));
      assert.equal(first.width, second.width);
      if (width === 390) {
        const contentWidth = await panel.evaluate(node => {
          const { paddingLeft, paddingRight } = getComputedStyle(node);
          return node.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
        });
        assert.ok(first.height >= 44 && second.height >= 44);
        assert.ok(first.y + first.height <= second.y);
        assert.equal(first.x, second.x);
        assert.ok(Math.abs(first.width - contentWidth) < 1 && Math.abs(second.width - contentWidth) < 1);
      } else {
        assert.equal(first.y, second.y);
        assert.ok(first.x + first.width < second.x);
      }
      assert.equal(desk.all('term.open').length, 1);
      await shot('two-conductors');

      const color = () => name.locator('.st-chatSessionList__title').evaluate(node => getComputedStyle(node).color);
      const presentColor = await color();
      desk.drop();
      await panel.getByText(messages['repository.away'].fr, { exact: true }).waitFor();
      assert.equal(await panel.getByRole('button').count(), 0);
      assert.notEqual(await color(), presentColor);
      await shot('workstation-away');
    });
  }
}

const storage = 'sentropic.remote.pane.split';
const metrics = (element: Locator) => element.evaluate(node => {
  const { fontSize, lineHeight } = getComputedStyle(node);
  return [fontSize, lineHeight];
});
// The standalone bundle and its scoped styles are compiled together, separately from the site.
async function standalonePane(page: Page) {
  const modulePath = '/assets/portfolio-pane-fixture.js';
  const cssPath = '/assets/portfolio-pane-fixture.css';
  await page.route('**' + modulePath, route => route.fulfill({
    path: fileURLToPath(import.meta.resolve('@sentropic/chat-ui/pane')), contentType: 'text/javascript',
  }));
  await page.route('**' + cssPath, route => route.fulfill({
    path: fileURLToPath(import.meta.resolve('@sentropic/chat-ui/pane.css')), contentType: 'text/css',
  }));
  await page.addStyleTag({ url: cssPath });
  return modulePath;
}

for (const device of ['phone', 'desktop'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`should show attachment offers, ready files and refusals on ${device} in ${theme}`, async t => {
      const lang = 'fr';
      const { page, row, desk } = await paneFixture(t, lang, theme, device, false, false, true);
      await row.click();
      const conversation = page.locator('#conversation');
      const composer = conversation.locator('.compose');
      const add = composer.getByRole('button', { name: messages['chat.files.add'][lang] });
      const send = composer.getByRole('button', { name: messages['chat.send'][lang] });
      const input = composer.getByRole('textbox');
      const thread = conversation.getByRole('log');
      const shot = (state: string) => page.screenshot({
        path: `/shots/remote-composer-${device === 'phone' ? 390 : 1440}-${theme}-file-${state}.png`,
        animations: 'disabled',
      });
      await input.waitFor();
      assert.equal(await add.count(), 0);
      desk.files(true);
      await add.waitFor();
      const size = device === 'phone' ? 44 : 32;
      const plus = (await add.boundingBox())!;
      assert.deepEqual([plus.width, plus.height], [size, size]);
      assert.ok(plus.x < (await composer.locator('.setting').first().boundingBox())!.x);
      await add.press('ArrowDown');
      const option = page.getByRole('option', { name: messages['chat.files.add'][lang] });
      await option.waitFor();
      await shot('offered');
      const chooser = page.waitForEvent('filechooser');
      await option.press('Enter');
      await (await chooser).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Local notes') });
      await composer.getByText('notes.txt', { exact: true }).waitFor();
      assert.equal(desk.all('x-sx-file').length, 0);
      await shot('ready');
      await composer.getByRole('button', { name: messages['chat.files.remove'][lang] }).click();
      await composer.getByText('notes.txt', { exact: true }).waitFor({ state: 'detached' });
      await input.evaluate(el => {
        const data = new DataTransfer();
        data.items.add(new File(['Local notes'], 'notes.txt', { type: 'text/plain' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      });
      await composer.getByText('notes.txt', { exact: true }).waitFor();
      await composer.getByRole('button', { name: messages['chat.files.remove'][lang] }).click();
      await composer.evaluate(el => {
        const data = new DataTransfer();
        for (const name of ['notes.txt', 'one.txt', 'two.txt', 'three.txt', 'extra.txt']) {
          data.items.add(new File(['Local notes'], name, { type: 'text/plain' }));
        }
        el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
      });
      await composer.getByText(messages['chat.why.file-many'][lang], { exact: true }).waitFor();
      const remove = composer.getByRole('button', { name: messages['chat.files.remove'][lang] });
      assert.equal(await remove.count(), 4);
      assert.ok(await composer.evaluate(el => el.scrollWidth <= el.clientWidth));
      for (let i = 0; i < 3; i++) await remove.last().click();
      desk.refuseUpload('file-type');
      await send.click();
      await thread.getByText(messages['chat.why.file-type'][lang], { exact: true }).waitFor();
      await composer.getByText('notes.txt', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(desk.all('term.in').length, 0);
      assert.equal(await input.inputValue(), '');
      assert.equal(await send.isDisabled(), true);
      await shot('refused');
      assert.doesNotMatch(await conversation.innerText(), /\b(?:terminal|attente)\b/iu);
      desk.refuseUpload('file-cut');
      await composer.locator('input[type=file]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Local notes') });
      await composer.getByText(messages['chat.files.ready'][lang], { exact: true }).waitFor();
      await send.click();
      await composer.getByText(messages['chat.notSent'][lang], { exact: true }).waitFor();
      assert.equal(await composer.getByText(messages['chat.files.ready'][lang], { exact: true }).count(), 0);
      await thread.getByRole('button', { name: messages['chat.retry'][lang], exact: true }).waitFor();
      await shot('cut');
      desk.refuseUpload();
      await send.click();
      const typed = await desk.next('term.in', frame => frame.dataB64 === 'IA==');
      assert.deepEqual(typed.files, ['A'.repeat(22)]);
      const returned = await desk.next('term.in', frame => frame.dataB64 === 'DQ==');
      assert.equal(returned.files, undefined);
      const echo = tape('uploaded');
      echo.user('(attached: notes.txt )');
      echo.done();
      desk.goOn(echo.events);
      await thread.getByText(messages['chat.received'][lang], { exact: true }).waitFor();
      await composer.getByText('notes.txt', { exact: true }).waitFor({ state: 'detached' });
      desk.files(false);
      await add.waitFor({ state: 'detached' });
      assert.ok(await conversation.evaluate(el => el.scrollWidth <= el.clientWidth));
    });
  }
}
const shares = ['menu', 'terminal', 'tokens', 'checks', 'trace', 'dialog', 'keyboard', 'files'];
const names = {
  en: ['Menu review', 'Terminal missing after reconnect', 'Clean up spacing tokens', 'Run the browser suite', 'Read the reconnect trace', 'Check dialog focus', 'Review keyboard navigation', 'Split the save tests'],
  fr: ['Relecture du menu', 'Terminal non rouvert après reprise', 'Nettoyer les tokens d’espacement', 'Relancer la suite navigateur', 'Lire la trace de reprise', 'Vérifier le focus du dialogue', 'Relire la navigation clavier', 'Isoler les tests de sauvegarde'],
};
const projects = ['sent-tech-design-system', 'sentropic', 'sent-tech-design-system', 'h2a', 'h2a', 'stp-games', 'stp-games', 'sentropic'];

async function paneFixture(t: TestContext, lang: 'en' | 'fr', theme: 'light' | 'dark', capture?: 'phone' | 'desktop',
  waiting = false, scrolling = false, attachments = false) {
  const { page, live } = await liveBrowser(t, {}, lang, theme, capture === 'desktop' ? undefined : capture === 'phone' ? phoneCapture : screen);
  const turn = tape('resume');
  if (attachments) {
    turn.user('Vérifie le retour du focus avec Échap.');
    turn.words('Le focus revient sur le bouton qui a ouvert le menu.');
  } else if (capture && !scrolling) {
    turn.user(lang === 'fr' ? 'Après une reprise, le fil revient mais le terminal reste vide. Tu peux regarder ?' : 'After reconnecting, the thread comes back but the terminal stays empty. Can you check?');
    turn.words(lang === 'fr' ? 'La reprise garde le curseur du terminal. J’ai ajouté un test qui coupe le broker et vérifie que la sortie reprend au bon endroit.' : 'Reconnect keeps the terminal cursor. I added a test that replaces the broker and verifies that output resumes at the right offset.');
  } else {
    turn.user('Review the menu with the keyboard');
    turn.words('Escape restores focus to the menu button.\n'.repeat(60));
  }
  turn.done();
  // Give the fixture's shares distinct published names on their way into the real catalogue.
  await page.addInitScript((titles) => {
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const frame = parse(text, reviver);
      if (frame?.t === 'cat.snapshot.part') for (const row of frame.rows) Object.assign(row, titles[row.sid]);
      return frame;
    };
  }, Object.fromEntries(shares.map((sid, index) => [sid, {
    name: names[lang][index], workspaceName: capture ? projects[index] : 'sentropic',
    workspaceId: capture ? 'fixture-' + projects[index] : 'ws-live',
    ...(waiting && index >= 4 ? { workStatus: 'waiting' } : {}),
    ...(capture && index === (attachments ? 0 : 1) ? { summary: { model: 'claude-opus-4-6' } } : {}),
  }])));
  await page.reload();
  const desk = await workstation(t, live, [...shares].sort(), 'state.active', { workspaceId: 'ws-live' }, turn.events);
  const row = page.locator('[data-zone=tree]').getByRole('button', { name: new RegExp('^' + names[lang][0] + ' · ') });
  await row.waitFor({ timeout: 5000 });
  return { page, row, desk };
}

for (const [lang, theme] of [['en', 'light'], ['fr', 'dark']] as const) {
  test(`should fill a 360 by 640 phone with the shared rail in ${lang}, ${theme}`, async t => {
    const { page } = await paneFixture(t, lang, theme, undefined, true);
    const pane = page.locator('.remote-pane');
    const activity = pane.locator('[data-zone=activity]');
    assert.equal(await pane.getByRole('button', { name: messages['pane.title'][lang], exact: true }).count(), 1);
    const split = pane.getByRole('separator');
    assert.equal(await split.getAttribute('aria-valuenow'), '30');
    assert.equal((await split.boundingBox())!.height, 44);
    const tree = pane.locator('[data-zone=tree]');
    assert.equal(await tree.locator('.st-chatSessionList__title').first().evaluate(node => getComputedStyle(node).fontSize), '14px');
    assert.equal(await tree.locator('.st-chatSessionList__meta').first().evaluate(node => getComputedStyle(node).fontSize), '14px');
    assert.equal(await tree.getByText("agent", { exact: true }).filter({ visible: true }).count(), 0);
    const last = tree.locator('[data-row]').last();
    const box = (await tree.boundingBox())!;
    const edge = box.y + box.height;
    const bottom = () => last.evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(await bottom() > edge);
    const cue = () => tree.evaluate(el => getComputedStyle(el, '::after').opacity);
    assert.equal(await cue(), '1');
    // The browser keeps the first pixels of a touch for itself: one gesture can rest just before the end of the list.
    const left = () => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    for (let gesture = 0; gesture < 3 && await left() >= 1; gesture++) await swipe(page, { x: 165, y: edge - 32 }, { y: -320 });
    assert.ok(await tree.evaluate(el => el.scrollTop > 0));
    t.diagnostic(`Last row bottom ${await bottom()}px, panel top ${edge}px`);
    assert.ok(await bottom() <= edge);
    await page.waitForFunction(() => getComputedStyle(document.querySelector("[data-zone=tree]")!, "::after").opacity === "0");
    assert.ok(await last.evaluate(el => el.getBoundingClientRect().top) >= (await tree.boundingBox())!.y);
    assert.equal(await activity.getByRole('tab').count(), 0);
    const decisions = activity.locator('.remote-request > span:nth-child(2)');
    assert.deepEqual((await decisions.allTextContents()).sort(), names[lang].slice(4).sort());
    const side = page.locator('st-chat-code-workspace > aside.st-appShell__navigationPanel');
    assert.equal(await side.evaluate(node => node.getBoundingClientRect().bottom), 640);
    const colors = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.match(colors, theme === 'dark' ? /^oklch\(0\.15 / : /^rgb\(255, 255, 255\)$/);
    assert.equal(await pane.evaluate(node => node.clientWidth), await side.evaluate(node => node.clientWidth));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    const widths = await tree.locator('.groupLine .disclose, .st-agentRow__main').evaluateAll(rows => rows.slice(0, 3).map(el => el.getBoundingClientRect().left));
    assert.ok(widths[2] > widths[1] && widths[1] > widths[0]);
    assert.equal(await pane.getByRole('button', { name: messages['pane.expand'][lang] + ' ' + names[lang][0], exact: true }).count(), 0);
    assert.deepEqual(await pane.locator('button:visible,[role=separator]:visible').evaluateAll(els => els.filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.height < 44 || rect.width < 44;
    }).map(el => el.outerHTML)), []);
    const collapse = pane.getByRole('button', { name: messages['pane.collapse'][lang] + ' ' + messages['pane.shared'][lang], exact: true });
    await collapse.tap();
    assert.equal(await pane.locator('[data-session-id]').count(), 0);
    assert.equal(await side.evaluate(node => node.getBoundingClientRect().bottom), 640);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), storage), null);
  });
}

test('should resize by finger or keyboard, remember a gesture and scroll both zones independently', async t => {
  const { page, row } = await paneFixture(t, 'fr', 'light', undefined, true);
  const split = page.getByRole('separator', { name: messages['pane.resize'].fr });
  const share = () => split.getAttribute('aria-valuenow');
  const saved = () => page.evaluate(key => localStorage.getItem(key), storage);
  const activity = page.locator('[data-zone=activity]');
  const tree = page.locator('[data-zone=tree]');
  const checkSize = async (percent: number) => {
    await page.waitForFunction(expected => {
      const host = document.querySelector(".remote-pane");
      const panel = host?.querySelector("[data-zone=activity]")?.closest('.st-panelSection');
      return host && panel && Math.abs(panel.getBoundingClientRect().height - host.getBoundingClientRect().height * expected / 100) < 1;
    }, percent);
    assert.equal(await share(), String(percent));
  };
  await checkSize(30);
  await split.tap();
  assert.equal(await saved(), null);
  await row.tap();
  await page.getByRole('button', { name: messages['pane.navigation'].fr, exact: true }).tap();
  const box = (await split.boundingBox())!;
  await swipe(page, { x: box.x + 120, y: box.y + 22 }, { y: -200 });
  await checkSize(50);
  assert.equal(await saved(), '50');
  await split.press('Home');
  await checkSize(20);
  const read = await tree.evaluate(el => { el.scrollTop = 75; return el.scrollTop; });
  assert.ok(read > 0);
  const scrolled = await activity.evaluate(el => { el.scrollTop = 60; return el.scrollTop; });
  assert.ok(scrolled > 0);
  assert.equal(await tree.evaluate(el => el.scrollTop), read);
  await tree.evaluate(el => { el.scrollTop = 0; });
  assert.equal(await activity.evaluate(el => el.scrollTop), scrolled);
  await split.press('ArrowUp');
  assert.equal(await saved(), '25');
  await page.reload();
  await split.waitFor({ timeout: 5000 });
  await checkSize(25);
});

test('the two bands fold independently and the rail restores search and section focus', async t => {
  const { page, row } = await paneFixture(t, 'en', 'light', 'desktop', true);
  const pane = page.locator('.remote-pane');
  const button = (name: string) => pane.getByRole('button', { name, exact: true });
  const split = pane.getByRole('separator');
  const tree = pane.locator('[data-zone=tree]');
  const activity = pane.locator('[data-zone=activity]');
  for (const [label, hidden, kept] of [
    [messages['pane.title'].en, tree, activity],
    [messages['pane.decisions'].en, activity, tree],
  ] as const) {
    await button(label).press('Enter');
    await hidden.waitFor({ state: 'hidden' });
    assert.equal(await kept.isVisible(), true);
    assert.equal(await split.count(), 0);
    await button(label).press('Enter');
    await split.waitFor();
    assert.equal(await split.getAttribute('aria-valuenow'), '30');
  }
  assert.equal((await row.boundingBox())!.height, 30);
  await button(messages['sessions.close'].en).click();
  await page.getByRole('button', { name: messages['pane.search'].en, exact: true }).press('Enter');
  const search = pane.getByRole('searchbox');
  await search.waitFor();
  assert.ok(await search.evaluate(node => document.activeElement === node));
  await search.fill(names.en[1]);
  await row.waitFor({ state: 'hidden' });
  assert.equal(await pane.locator('[data-session-id]').count(), 1);
  await search.press('Escape');
  await row.waitFor();
  assert.equal(await pane.locator('[data-session-id]').count(), shares.length);
  await button(messages['sessions.close'].en).click();
  assert.ok(await page.getByRole('button', { name: messages['pane.search'].en, exact: true })
    .evaluate(node => document.activeElement === node));
});

test('should render hostile share text literally under the site policy', async t => {
  const { live, page } = await liveBrowser(t, {}, 'en', 'light', screen);
  const name = '<img src=x onerror="document.title=1"> Review';
  const workspace = '<b>sentropic</b>';
  await page.addInitScript(label => {
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const frame = parse(text, reviver);
      if (frame?.t === 'cat.snapshot.part') for (const row of frame.rows) row.workspaceName = label;
      return frame;
    };
  }, workspace);
  await page.reload();
  await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name });
  await page.getByRole('button', { name: new RegExp('^' + name + ' · ') }).tap({ timeout: 5000 });
  await page.getByRole('button', { name: messages['pane.navigation'].en, exact: true }).tap();
  const pane = page.locator('.remote-pane');
  assert.equal(await pane.getByText(workspace, { exact: true }).count(), 1);
  assert.equal(await pane.locator('[data-zone=tree]').getByText(name, { exact: true }).count(), 1);
  assert.equal(await page.locator('[slot=header-actions] strong').textContent(), name);
  assert.equal(await pane.locator('img, b').count(), 0);
  assert.equal(await page.title(), 'Sentropic Remote');
});

test('should open on tap, keep the drawer scope and return to the draft with Enter', async t => {
  const { page, row, desk } = await paneFixture(t, 'en', 'light', undefined, true);
  await row.tap();
  const pane = page.locator('.remote-pane');
  assert.equal((await desk.next('term.open')).sid, shares[0]);
  const thread = page.locator('#conversation').getByRole('log');
  const draft = page.locator('#conversation textarea');
  await thread.getByText('Escape restores focus to the menu button.').first().waitFor({ timeout: 5000 });
  assert.deepEqual(await thread.locator('.st-chatMessage__text').evaluateAll(nodes => [...new Set(nodes.map(node => getComputedStyle(node).fontSize))]), ['15px']);
  assert.equal(await draft.evaluate(node => getComputedStyle(node).fontSize), '16px');
  assert.equal(await page.locator('.remote-name > strong').evaluate(node => getComputedStyle(node).fontSize), '14px');
  assert.equal(await page.locator('.remote-tabs').count(), 0);
  await draft.fill('Still writing', { timeout: 5000 });
  await thread.evaluate(el => { el.scrollTop = 100; });
  const sessions = page.getByRole('button', { name: messages['pane.navigation'].en, exact: true });
  const workspace = pane.getByRole('button', { name: /^sentropic · / });
  const activity = pane.locator('[data-zone=activity]');
  const decisions = pane.getByRole('button', { name: messages['pane.decisions'].en, exact: true });
  for (const returnBy of ['escape', 'same']) {
    await sessions.tap();
    assert.equal(await row.getAttribute('aria-current'), 'true');
    await activity.getByText(names.en[4], { exact: true }).waitFor();
    await pane.getByRole('button', { name: 'Collapse sentropic', exact: true }).tap();
    assert.equal(await workspace.getAttribute('aria-current'), 'true');
    assert.equal(await row.count(), 0);
    await pane.getByRole('button', { name: 'Expand sentropic', exact: true }).tap();
    assert.equal(await page.locator('#main-panel').evaluate(el => el.inert), true);
    await decisions.focus();
    await page.keyboard.press('Tab');
    assert.equal(await pane.getByRole('dialog').locator('button:focus').count(), 1);
    if (returnBy === 'escape') await page.keyboard.press('Escape');
    else await row.press('Enter');
    assert.equal(await draft.inputValue(), 'Still writing');
    assert.equal(await thread.evaluate(el => el.scrollTop), 100);
    assert.equal(await sessions.evaluate(el => document.activeElement === el), true);
    if (returnBy === 'escape') {
      await sessions.tap();
      assert.equal(await row.getAttribute('aria-current'), 'true');
      await row.press('Enter');
    }
  }
  await sessions.tap();
  assert.equal(await row.getAttribute('aria-current'), 'true');
  await decisions.tap();
  await activity.waitFor({ state: 'hidden' });
  await row.press('Enter');
  await sessions.tap();
  assert.equal(await decisions.getAttribute('aria-expanded'), 'false');
  await decisions.tap();
  await activity.getByText(names.en[4], { exact: true }).waitFor({ timeout: 2000 });
  assert.equal(await activity.locator('.remote-request').count(), 4);
});

test('should keep the desktop composer centered and allow keyboard scrolling without a programmatic outline', async t => {
  const { page, row, desk } = await paneFixture(t, 'fr', 'light', 'desktop', false, true);
  await row.press('Enter');
  const conversation = page.locator('#conversation');
  const composer = conversation.locator('textarea');
  await composer.waitFor();
  assert.equal(await page.locator('.remote-tabs').count(), 0);
  const center = await composer.evaluate(node => {
    const style = getComputedStyle(node);
    return parseFloat(style.paddingBlockStart) + parseFloat(style.lineHeight) / 2 - node.clientHeight / 2;
  });
  assert.ok(Math.abs(center) <= 1, `First line is ${center}px from the middle of the field`);
  const log = conversation.getByRole('log');
  const focus = () => log.evaluate(node => [document.activeElement === node, getComputedStyle(node).outlineStyle]);
  assert.deepEqual(await focus(), [true, 'none']);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.deepEqual(await focus(), [true, 'solid']);
  await log.getByText('Escape restores focus to the menu button.').first().waitFor();
  await page.keyboard.press('PageUp');
  const latest = conversation.getByRole('button', { name: messages['chat.latest'].fr, exact: true });
  await latest.waitFor();
  assert.deepEqual(await metrics(latest), ['15px', '21px']);
  await latest.press('Enter');
  assert.deepEqual(await focus(), [true, 'none']);
  const next = tape('menu-follow-up');
  next.user('Check the menu again.');
  next.words('The keyboard focus stays in place.');
  next.done();
  desk.goOn(next.events);
  await log.getByText('The keyboard focus stays in place.').waitFor();
  assert.deepEqual(await focus(), [true, 'none']);
  // Losing window focus can fire blur while the log is still the active element.
  await log.dispatchEvent('blur');
  assert.deepEqual(await focus(), [true, 'none']);
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await focus(), [true, 'solid']);
});

for (const lang of ['fr', 'en'] as const) for (const theme of ['light', 'dark'] as const) {
  for (const device of ['phone', 'desktop'] as const) {
    test(`should open a conversation from the ${device} list in ${lang}, ${theme}`, async t => {
      const { page, desk } = await paneFixture(t, lang, theme, device);
      const tree = page.locator('[data-zone=tree]');
      const phone = device === 'phone';
      assert.equal(await tree.getByText('sent-tech-design-system', { exact: true }).count(), 1);
      assert.deepEqual(await metrics(tree.locator('.st-chatSessionList__title').first()), ['14px', '21px']);
      assert.deepEqual(await metrics(tree.locator('.st-chatSessionList__meta').first()), phone ? ['14px', '20px'] : ['13px', '17px']);
      if (phone) {
        assert.ok(await tree.evaluate(node => node.scrollWidth <= node.clientWidth));
        assert.ok(await tree.locator('button:visible').evaluateAll(buttons => buttons.every(button => {
          const { width, height } = button.getBoundingClientRect();
          return width >= 44 && height >= 44;
        })));
      }
      const capture = async (state: string) => {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.screenshot({ path: `/shots/today-${device}-${state}-${lang}-${theme}.png`, animations: 'disabled' });
      };
      if (device === 'phone') await capture('list');
      const open = page.getByRole('button', { name: new RegExp('^' + names[lang][1] + ' · ') });
      await open.click({ timeout: 2000 });
      assert.equal((await desk.next('term.open')).sid, shares[1]);
      const conversation = page.locator('#conversation');
      await conversation.getByText(lang === 'fr' ? /La reprise garde le curseur/ : /Reconnect keeps the terminal cursor/).waitFor({ timeout: 5000 });
      assert.deepEqual(await conversation.locator('.st-chatMessage__text').evaluateAll(nodes => nodes.map(node => {
        const { fontSize, lineHeight, fontWeight } = getComputedStyle(node);
        return [fontSize, lineHeight, fontWeight];
      })), [['15px', '21px', '400'], ['15px', '21px', '400']]);
      assert.deepEqual(await metrics(page.locator('.remote-name > strong')), ['14px', '21px']);
      const idle = page.locator('.remote-name').getByRole('img', { name: messages['work.idle'][lang], exact: true });
      assert.deepEqual(await idle.evaluate(mark => {
        const circle = getComputedStyle(mark, '::before');
        return [circle.width, circle.height, circle.borderWidth];
      }), ['8px', '8px', '1px']);
      assert.deepEqual(await metrics(conversation.locator('textarea')), phone ? ['16px', '22px'] : ['15px', '21px']);
      const composer = conversation.locator('.compose');
      const input = composer.getByRole('textbox');
      const send = composer.getByRole('button', { name: messages['chat.send'][lang], exact: true });
      assert.equal(await composer.getByRole('button').count(), 2);
      assert.equal(await composer.getByRole('status').count(), 0);
      assert.equal(await composer.getByText('Opus 4.6', { exact: true }).count(), 1);
      assert.equal(await composer.getByText(lang === 'fr' ? 'Inconnu' : 'Unknown', { exact: true }).count(), 0);
      assert.equal(await composer.locator('.setting').count(), 1);
      assert.deepEqual(await metrics(composer.locator('.setting').first()), ['11px', '17px']);
      const logo = (await composer.locator('.setting svg').first().boundingBox())!;
      const text = await input.evaluate((field) => {
        const { paddingLeft, paddingTop } = getComputedStyle(field);
        const box = field.getBoundingClientRect();
        return [box.left + parseFloat(paddingLeft), box.top + parseFloat(paddingTop) - field.closest('.compose')!.getBoundingClientRect().top];
      });
      assert.ok(Math.abs(text[0] - logo.x) <= 1, `the text starts at the model logo: ${text[0]} and ${logo.x}`);
      assert.ok(text[1] >= 8, `the text keeps 8 px under the line: ${text[1]}`);
      const bounds = (await send.boundingBox())!;
      const bar = (await composer.boundingBox())!;
      const below = bar.y + bar.height - bounds.y - bounds.height;
      if (phone) {
        assert.deepEqual([bounds.width, bounds.height, below], [44, 44, 0]);
        assert.deepEqual(await send.evaluate(button => {
          const { width, height, bottom } = getComputedStyle(button, '::before');
          const rect = button.getBoundingClientRect();
          return [width, height, bottom, document.elementFromPoint(rect.left + 1, rect.bottom - 1) === button];
        }), ['32px', '32px', '8px', true]);
      } else assert.deepEqual([bounds.width, bounds.height, below], [32, 32, 8]);
      assert.deepEqual(await metrics(conversation.locator('.chat-message-action-button').first()), ['13px', '19px']);
      if (phone) {
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
        assert.ok(await conversation.getByRole('log').evaluate(node => node.scrollWidth <= node.clientWidth));
      }
      if (device === 'desktop') assert.equal(await page.locator('.xterm').count(), 0);
      await capture('conversation');
      if (lang === 'fr') {
        const shot = (state: string) => page.screenshot({
          path: `/shots/remote-composer-${phone ? 390 : 1440}-${theme}-${state}.png`, animations: 'disabled',
        });
        await input.fill('Vérifie le retour du focus.');
        await send.and(page.locator(':enabled')).waitFor();
        await shot('draft');
        const running = tape('menu-in-progress');
        running.user('Vérifie la navigation au clavier.');
        running.words('Je vérifie le retour du focus.');
        desk.goOn(running.events);
        const stop = composer.getByRole('button', { name: messages['chat.stop'].fr, exact: true });
        await stop.waitFor();
        const [left, right] = [(await stop.boundingBox())!, (await send.boundingBox())!];
        const gap = right.x - left.x - left.width;
        assert.deepEqual([left.width, left.height, left.y, gap], phone ? [44, 44, right.y, 0] : [32, 32, right.y, 8]);
        assert.equal(await send.isDisabled(), true);
        assert.equal(await input.inputValue(), 'Vérifie le retour du focus.');
        await shot('running');
      }
      if (device === 'phone') {
        await page.getByRole('button', { name: messages['pane.navigation'][lang], exact: true }).click();
        await open.waitFor({ timeout: 2000 });
        await capture('drawer');
      }
      assert.equal(await page.locator('.remote-pane').isVisible(), true);
    });
  }
}

for (const theme of ['light', 'dark'] as const) for (const width of [390, 1440]) {
  test(`should render a growing Markdown reply at ${width}px in ${theme}`, async t => {
    const { page, live } = await liveBrowser(t, {}, 'en', theme, width === 390 ? phoneCapture : undefined);
    const prompt = 'Keep my **literal Markdown** and `code`.';
    const long = 'terminal_output_column_'.repeat(10);
    const start = [
      '# Reconnect checks', '', '- **Cursor restored**', '- Use `resume()`', '',
      '1. Open the terminal', '2. Confirm the cursor', '',
      '[Guide](/guide) · [Reference](https://example.org/reference) · ![Terminal trace](https://media.example.org/trace.png)', '',
      '[](/unlabelled) ![](https://media.example.org/unlabelled.png)', '',
      '[Script link](javascript:alert%281%29) · [Data link](data:text/html,example)', '',
      '<img id="raw-markdown-image" src="https://media.example.org/raw.png">', '',
      '| Check | Result |', '| --- | --- |', '| Offset | Ret',
    ].join('\n');
    const turn = tape('markdown');
    turn.user(prompt);
    turn.emit('content_delta', { delta: start });
    const desk = await workstation(t, live, ['shell-1'], 'state.active',
      { workspaceId: 'ws-live', name: 'Markdown review' }, turn.events.slice());
    const requests: string[] = [];
    await page.route('https://media.example.org/**', route => {
      requests.push(route.request().url());
      return route.abort();
    });
    await page.getByRole('button', { name: /^Markdown review · / }).click();
    await desk.next('term.open');
    const log = page.getByRole('log');
    const user = log.locator('article[data-role=user]');
    const reply = log.locator('article[data-role=assistant] [data-message][data-part]');
    const heading = reply.getByRole('heading', { name: 'Reconnect checks', level: 1 });
    await heading.waitFor();
    await reply.getByRole('cell', { name: 'Ret', exact: true }).waitFor();
    assert.deepEqual(await metrics(heading), ['15px', '21px']);
    assert.equal(await reply.locator('ul > li').count(), 2);
    assert.equal(await reply.locator('ol > li').count(), 2);
    const bold = reply.locator('strong');
    assert.equal(await bold.textContent(), 'Cursor restored');
    assert.equal(await reply.locator('li code').textContent(), 'resume()');
    assert.equal(await bold.locator('[data-source-offset]').getAttribute('data-source-offset'),
      String(start.indexOf('Cursor restored')));
    for (const name of ['Guide', 'Reference', 'Terminal trace']) {
      const link = reply.getByRole('link', { name, exact: true });
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    }
    assert.equal(await reply.getByRole('link', { name: 'Terminal trace' }).getAttribute('href'), 'https://media.example.org/trace.png');
    assert.equal(await reply.locator('p').evaluateAll(nodes => nodes.filter(node => !node.textContent!.trim()).length), 0);
    assert.equal(await reply.locator('a[href$="/unlabelled"], a[href$="/unlabelled.png"]').count(), 0);
    for (const name of ['Script link', 'Data link']) {
      assert.equal(await reply.getByText(name, { exact: true }).count(), 1);
      assert.equal(await reply.getByRole('link', { name }).count(), 0);
    }
    assert.equal(await reply.locator('img, #raw-markdown-image, [href^="javascript:"], [href^="data:"]').count(), 0);
    assert.deepEqual(requests, []);
    assert.equal(await user.getByText(prompt, { exact: true }).count(), 1);
    assert.equal(await user.locator('strong, code').count(), 0);
    const tail = `ained |\n| Trace | ${long} |\n\n\`\`\`text\n${long}`;
    turn.emit('content_delta', { delta: tail });
    desk.goOn(turn.events.slice(2));
    await reply.getByRole('cell', { name: 'Retained', exact: true }).waitFor();
    const code = reply.locator('pre code [data-source-offset]');
    await code.waitFor();
    assert.equal(await code.textContent(), long);
    assert.equal(await code.getAttribute('data-source-offset'), String(start.length + tail.lastIndexOf(long)));
    if (width === 390) {
      for (const frame of [reply.getByRole('table').locator('..'), reply.locator('pre')]) {
        assert.ok(await frame.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).overflowX === 'auto'));
      }
      const [frameBox, title] = [reply.getByRole('table').locator('..'), reply.getByRole('columnheader', { name: 'Result' }).getByText('Result')];
      const [outer, inner] = [(await frameBox.boundingBox())!, (await title.boundingBox())!];
      assert.ok(inner.x + inner.width <= outer.x + outer.width);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      assert.ok(await log.evaluate(node => node.scrollWidth <= node.clientWidth));
    }
    await heading.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: `/shots/remote-markdown-${width}-${theme}.png`, animations: 'disabled' });
    if (width === 390) for (const frame of [reply.getByRole('table').locator('..'), reply.locator('pre')]) {
      await frame.focus();
      await page.keyboard.press('ArrowRight');
      await frame.evaluate(node => new Promise<void>(done => {
        const look = () => node.scrollLeft > 0 ? done() : requestAnimationFrame(look);
        look();
      }));
    }
    turn.emit('content_delta', { delta: '\n```\n\nChecks complete.' });
    turn.done();
    desk.goOn(turn.events.slice(3));
    await reply.getByText('Checks complete.', { exact: true }).waitFor();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
    await user.getByRole('button', { name: words('en').copy, exact: true }).click();
    await user.getByText(words('en').copied, { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), prompt);
    if (width === 390 && theme === 'light') {
      const context = page.context();
      await context.route('**/guide', route => route.fulfill({ body: 'Guide' }));
      const opened = context.waitForEvent('page');
      await reply.getByRole('link', { name: 'Guide', exact: true }).click();
      const tab = await opened;
      await tab.waitForURL('**/guide');
      assert.equal(await tab.evaluate(() => window.opener), null);
      await tab.close();
    }
  });
}

test('should keep one-sided accents off rounded controls', async t => {
  const { page, row } = await paneFixture(t, 'fr', 'light');
  await row.tap();
  await page.getByRole('button', { name: messages['pane.navigation'].fr, exact: true }).tap();
  assert.equal(await row.getAttribute('aria-current'), 'true');

  const accents = await page.locator('body *').evaluateAll(elements => elements.flatMap(element => {
    if (element.getClientRects().length === 0) return [];
    const style = getComputedStyle(element);
    const corners = [style.borderTopLeftRadius, style.borderTopRightRadius,
      style.borderBottomRightRadius, style.borderBottomLeftRadius];
    if (!corners.some(radius => Number.parseFloat(radius) > 0)) return [];
    const flatShadows = style.boxShadow.replace(/\([^)]*\)/g, '').split(',');
    const insetStripe = flatShadows.some(shadow => {
      const [x, y, blur, spread] = [...shadow.matchAll(/(-?[\d.]+)px/g)].map(match => Number(match[1]));
      return shadow.includes('inset') && Boolean(x) !== Boolean(y) && !blur && !spread;
    });
    const sides = ['top', 'right', 'bottom', 'left'].filter(side => {
      const color = style.getPropertyValue('border-' + side + '-color');
      return Number.parseFloat(style.getPropertyValue('border-' + side + '-width')) > 0 &&
        color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)';
    });
    return insetStripe || sides.length === 1
      ? [{ element: element.outerHTML.slice(0, 175), shadow: style.boxShadow, sides }]
      : [];
  }));
  assert.deepEqual(accents, []);
});

for (const theme of ['light', 'dark'] as const) for (const device of ['phone', 'desktop'] as const) {
  test(`should show the development portfolio hierarchy on ${device} in French, ${theme}`, async t => {
    const { page, desk } = await paneFixture(t, "fr", theme, device);
    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + names.fr[1] + ' · ') })).click();
    assert.equal((await desk.next("term.open")).sid, shares[1]);
    await page.locator("#conversation").getByText(/La reprise garde le curseur/).waitFor({ timeout: 5000 });
    if (device === "phone") {
      await page.getByRole("button", { name: messages["pane.navigation"].fr, exact: true }).click();
    } else {
      assert.equal(await page.locator('.xterm').count(), 0);
    }
    const target = page.locator('.remote-pane');
    const modulePath = await standalonePane(page);

    await page.evaluate(async ({ modulePath, fixture, signLabels }) => {
      const { buildPaneTree, mountPortfolioPane, rowsForScope } =
        await import(modulePath) as typeof import('@sentropic/chat-ui/pane');
      const host = document.querySelector('.remote-pane')!;
      const nodes = buildPaneTree(fixture);
      const portfolio = nodes[0];
      const workspace = portfolio.children.find(node => node.label === 'sent-tech-design-system')!;
      let expanded = [portfolio.key, workspace.key];
      let activeTab: 'decisions' | 'tracking' = 'decisions';
      let scope = workspace;
      const find = (key: string, list = nodes): typeof workspace | undefined => {
        for (const node of list) {
          if (node.key === key) return node;
          const child = find(key, node.children);
          if (child) return child;
        }
        return undefined;
      };
      const activity = () => ({
        scope: scope.scope, scopeLabel: scope.label, selectedKey: scope.key, activeTab,
        decisions: rowsForScope(fixture, scope.scope, 'decisions'),
        tracking: rowsForScope(fixture, scope.scope, 'tracking'),
      });
      host.replaceChildren();
      // The standalone fixture supplies its own decisions after replacing the idle catalogue.
      host.classList.remove('noRequests');
      const pane = mountPortfolioPane(host, {
        layout: 'rail', nodes, expanded, ...activity(),
        words: {
          title: '', navigation: 'Portefeuilles', expand: 'Développer', collapse: 'Replier',
          open: 'Ouvrir la conversation', resize: 'Redimensionner la zone d’activité',
          decisions: 'Décisions', tracking: 'Suivi',
          decisionsUnavailable: 'Décisions indisponibles', trackingUnavailable: 'Suivi indisponible', signLabels,
        },
        onToggle(key, show) {
          expanded = show ? [...expanded, key] : expanded.filter(item => item !== key);
          pane.update({ expanded });
        },
        onSelect(key) {
          scope = find(key)!;
          pane.update(activity());
        },
        onTabChange(tab) {
          activeTab = tab;
          pane.update(activity());
        },
      });
    }, { modulePath, fixture: engineeringPane, signLabels: paneSignLabels.fr });

    const conductor = target.locator('[data-row="agent:dev/sent-tech-design-system/Menu au clavier"] > .line')
      .locator('.st-agentRow');
    assert.equal(await conductor.getAttribute('data-decision'), 'blocking');
    const capture = async (state: string) => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: "/shots/" + device + "-" + state + "-fr-" + theme + ".png", animations: 'disabled' });
    };
    await target.getByText('Rendre le focus au bouton').waitFor();
    await capture('folded');
    await target.getByRole('button', { name: 'Développer Menu au clavier', exact: true }).click();
    await target.locator("[data-decision=awaiting]").waitFor();
    if (device === 'phone') {
      const tree = target.locator('[data-zone=tree]');
      assert.deepEqual(await tree.locator('[data-row], .st-agentRow, .st-agentRow > button:visible').evaluateAll(rows => rows.flatMap(row => {
        const { left, right } = row.getBoundingClientRect();
        const parent = row.parentElement!.getBoundingClientRect();
        return left < parent.left - 0.5 || right > parent.right + 0.5
          ? [{ row: row.closest('[data-row]')?.getAttribute('data-row'), left, right, parentLeft: parent.left, parentRight: parent.right }]
          : [];
      })), [], 'rows fit their containers');

      const counter = conductor.locator('.st-agentRow__total');
      assert.equal(await counter.innerText(), '(3)');
      const [treeBox, counterBox] = await Promise.all([tree.boundingBox(), counter.boundingBox()]);
      assert.ok(treeBox && counterBox);
      assert.ok(treeBox.x + treeBox.width - counterBox.x - counterBox.width >= 11.5,
        'the child counter clears the drawer edge by at least 12 px');
    }
    const reviewer = target.getByRole('button', { name: 'reviewer · Relecture du menu · ' + paneSignLabels.fr.blocking, exact: true });
    await reviewer.click();
    assert.equal(await reviewer.getAttribute('aria-current'), 'true');
    await target.getByText('Rendre le focus au bouton').waitFor();
    await target.getByRole('tab', { name: 'Suivi', exact: true }).click();
    await target.getByText('Rejouer les tests clavier').waitFor();
    await capture("tracking");
    await target.getByRole("tab", { name: "Décisions", exact: true }).click();
    await capture("hierarchy");
  });
}

test('should show today’s workstation catalogue without enriching the received rows', async t => {
  const { page, live } = await liveBrowser(t, {}, 'fr', 'light', phoneCapture);
  const name = 'Terminal non rouvert après reprise';
  await workstation(t, live, ['terminal'], 'state.active', { workspaceId: 'ws-live', name });
  const pane = page.locator('.remote-pane');
  await pane.getByRole('button', { name: new RegExp('^' + name + ' · ') }).waitFor();
  assert.equal(await pane.getByRole('button', { name: messages['pane.decisions'].fr, exact: true }).count(), 0);
  assert.equal(await pane.getByRole('separator').count(), 0);
  assert.equal(await pane.locator('.st-agentRow__role:visible').count(), 0);
  const row = pane.getByRole('button', { name: new RegExp('^' + name + ' · ') });
  assert.equal(await row.locator('[data-sign], .st-chatSessionList__sign').count(), 1);
  assert.equal(await row.getByRole('img', { name: messages['work.idle'].fr, exact: true }).count(), 1);
  assert.deepEqual(await row.locator('.st-chatSessionList__sign').evaluate((mark) => {
    const circle = getComputedStyle(mark, '::before');
    return [circle.width, circle.height, circle.borderWidth];
  }), ['8px', '8px', '1px'], 'the mark of the list has the size of the mark beside the title');
  assert.equal(await row.getAttribute('aria-label'), name + ' · ' + messages['work.idle'].fr);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: '/shots/today-workstation-fr-light.png', animations: 'disabled' });
});

for (const theme of ['light', 'dark'] as const) {
  test(`should show all development session signs in the French drawer, ${theme}`, async t => {
    const { page, desk } = await paneFixture(t, 'fr', theme, 'phone');
    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + names.fr[1] + ' · ') })).tap();
    assert.equal((await desk.next('term.open')).sid, shares[1]);
    await page.locator('#conversation').getByText(/La reprise garde le curseur/).waitFor();
    const back = page.getByRole('button', { name: messages['pane.navigation'].fr, exact: true });
    assert.equal(await back.evaluate(button => getComputedStyle(button).webkitTapHighlightColor), 'rgba(0, 0, 0, 0)');
    await back.tap();
    const target = page.locator('.remote-pane');
    const modulePath = await standalonePane(page);

    await page.evaluate(async ({ modulePath, fixture, signLabels }) => {
      const { buildPaneTree, mountPortfolioPane, rowsForScope } =
        await import(modulePath) as typeof import('@sentropic/chat-ui/pane');
      const host = document.querySelector('.remote-pane')!;
      const statuses = new Map((['success', 'neutral', 'info', 'warning', 'error'] as const).map((tone, index) => {
        const { ref, tenantId, workspaceId } = fixture.agents[index + 3];
        return [`agent:${tenantId}/${workspaceId}/${ref}`, tone] as const;
      }));
      const nodes = buildPaneTree(fixture, fixture.decisions, new Set(), statuses);
      const [portfolio] = nodes;
      const [workspace] = portfolio.children;
      host.replaceChildren();
      host.classList.remove('noRequests');
      mountPortfolioPane(host, {
        layout: 'rail', nodes, expanded: [portfolio.key, workspace.key],
        selectedKey: workspace.key, scope: workspace.scope, scopeLabel: workspace.label,
        activeTab: 'decisions', decisions: rowsForScope(fixture, workspace.scope, 'decisions'), tracking: [],
        words: {
          title: '', navigation: 'Portefeuilles', expand: 'Développer', collapse: 'Replier',
          open: 'Ouvrir la conversation', resize: 'Redimensionner la zone d’activité',
          decisions: 'Décisions', tracking: 'Suivi',
          decisionsUnavailable: 'Décisions indisponibles', trackingUnavailable: 'Suivi indisponible', signLabels,
        },
      });
    }, { modulePath, fixture: signPane, signLabels: paneSignLabels.fr });

    const tree = target.locator('[data-zone=tree]');
    const activity = target.locator('[data-zone=activity]');
    const glyphs = { halted: '●', blocking: '●', awaiting: '●', success: '▶', neutral: '○', info: '◐', warning: '■', error: '✖' };
    for (const state of Object.keys(glyphs) as (keyof typeof glyphs)[]) {
      const label = paneSignLabels.fr[state];
      const sign = tree.getByRole('img', { name: label, exact: true });
      await sign.waitFor();
      assert.equal(await sign.getAttribute('data-sign'), state);
      assert.equal(await sign.getAttribute('title'), label);
      assert.equal(await sign.innerText(), glyphs[state]);
    }
    assert.equal(await tree.locator('[data-sign]').count(), 8);
    assert.deepEqual(await tree.locator('[data-sign]').evaluateAll(signs => signs.filter(sign => {
      const { top, bottom } = sign.getBoundingClientRect();
      const tree = sign.closest('[data-zone=tree]')!.getBoundingClientRect();
      return top < tree.top || bottom > tree.bottom;
    }).map(sign => sign.getAttribute('data-sign'))), [], 'all signs fit in the visible drawer');
    assert.equal(await activity.locator('[data-sign]').count(), 3);
    assert.doesNotMatch(await target.innerText(), /\b(?:Attendue|Bloquante)\b/i);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: `/shots/phone-drawer-signs-fr-${theme}.png`, animations: 'disabled' });
  });
}
