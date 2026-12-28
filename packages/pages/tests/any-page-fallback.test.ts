import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { decodeAnchor, resolveBlockTarget } from '@sentropic/design-system-review-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader } from './fixtures/any-page/reader.ts';
import { gestures } from './fixtures/any-page/gestures.ts';

test('an initial pageshow during activation does not replace the pending bridge', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(1800);
  let gates = 0;
  page.on('request', req => { if (new URL(req.url()).pathname==='/reader-gate') gates++; });
  await page.addInitScript(()=>{
    if (window !== top) return;
    new MutationObserver((_,observer)=>{
      if (document.querySelector('iframe[src$="/_reader/bridge"]')) {
        observer.disconnect();
        dispatchEvent(new PageTransitionEvent('pageshow',{persisted:false}));
      }
    }).observe(document,{childList:true,subtree:true});
  });
  await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  assert.equal(gates,1);
});

for (const width of [1440,390]) {
  test('page comments survive a blocked tool at ' + width, async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    const touch = width === 390;
    const page = await browser.newPage({viewport:{width,height:844},hasTouch:touch,isMobile:touch});
    if (touch) await page.addInitScript(()=>localStorage.setItem('locale','en'));
    await page.clock.install();
    const store = await serveReader(page,'strict',{failAgent:true});
    const open = async () => {
      const button = page.getByRole('button',{name:touch ? /^Comments, \d+/ : /^Commentaires, \d+/});
      await button.waitFor();
      await page.clock.fastForward(3000);
      await page.clock.fastForward(3000);
      if (touch) await button.tap();
      else await button.click();
      await page.getByText(touch ? 'Selection is unavailable on this page.' : 'La sélection est indisponible sur cette page.').waitFor();
      await page.locator('.review-tools button:disabled').first().waitFor();
      assert.equal(await page.locator('.review-tools button:disabled').count(),4);
    };
    await open();
    const panel = page.locator('.st-review-panel');
    const input = panel.getByRole('textbox');
    await input.fill('General observation');
    assert.equal(store.writes.length,0);
    const send = panel.getByRole('button',{name:touch ? 'Post' : 'Publier',exact:true});
    if (touch) await send.tap();
    else await send.click();
    await panel.getByText('General observation').waitFor();
    assert.equal(store.writes.length,3);
    const {anchor,shapeId} = store.annotations[0].visualAnchors[0];
    assert.equal(shapeId,'pick');
    assert.equal(anchor.kind,'ui');
    assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
    const root = {} as Element;
    assert.deepEqual(resolveBlockTarget(root,anchor.surfaceKey),{status:'resolved',element:root});
    await page.reload();
    await open();
    const summary = panel.locator('.summary');
    await summary.getByText('General observation').waitFor();
    await summary.getByText(touch ? 'Whole page' : 'Page entière',{exact:true}).waitFor();
    assert.equal(await summary.getByText(/Anchor needs review|Repère à revoir/).count(),0);
    assert.equal(store.writes.length,3);
  });
}

test('a removed block loses its mark and keeps its thread after a publication', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:844}});
  const store = await serveReader(page,'fragment');
  const {select,open} = gestures(page,'fragment','block',false);
  await select();
  store.replace();
  await page.reload();
  await open();
  const summary = page.locator('.st-review-panel .summary');
  await summary.getByText('fragment block',{exact:true}).waitFor();
  await summary.getByText('Repère à revoir').waitFor();
  assert.equal(await page.locator('button.st-review-pin').count(),0);
  await summary.click();
  await page.getByText('fragment block',{exact:true}).waitFor();
  assert.equal(store.writes.length,3);
});
