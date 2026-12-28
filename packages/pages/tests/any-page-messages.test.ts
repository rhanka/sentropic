import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader, raw } from './fixtures/any-page/reader.ts';

test('page scripts cannot receive the selection port or pick a target by dispatching events', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    if (location.origin === 'https://reader.example.test') localStorage.setItem('reader-test','site only');
  });
  const state = await serveReader(page,'intercept',true);
  await page.getByRole('button',{name:/^Commentaires, 0/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  const published = page.frame({url:raw+'/index.html'})!;
  assert.equal(await page.evaluate(()=>localStorage.getItem('reader-test')),'site only');
  const observed = await published.evaluate(async () => {
    const p = document.querySelector('p')!;
    parent.postMessage({protocol:'stp.review/1',kind:'ready',nonce:'AAAAAAAAAAAAAAAAAAAAAA'},'https://reader.example.test');
    parent.postMessage({type:'pick',serial:1},'https://reader.example.test');
    parent.postMessage({type:'submit',body:'forged'},'https://reader.example.test');
    p.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));
    p.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    return {port:document.body.dataset.receivedPort,session:localStorage.getItem('reader-test')};
  });
  assert.equal(observed.port,undefined);
  assert.equal(observed.session,null);
  assert.equal(await page.locator('.review-draft').count(),0);
  assert.deepEqual(state.writes,[]);
  await page.frameLocator('iframe.published-page').getByText('Morning observations').click();
  await page.locator('.review-draft textarea').waitFor();
  assert.deepEqual(state.writes,[]);
});
