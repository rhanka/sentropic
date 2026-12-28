import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader, raw } from './fixtures/any-page/reader.ts';
import { gestures } from './fixtures/any-page/gestures.ts';

test('the saved mark and input follow a new body, root and document.open after binding', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:844}});
  page.setDefaultTimeout(1800);
  const store = await serveReader(page,'fragment');
  const {select,verify} = gestures(page,'fragment','block',false);
  await select();
  await verify();
  const frame = page.frame({url:raw+'/index.html'})!;
  const mark = page.locator('.review-marks rect');
  for (const mode of ['body','root','open']) {
    const top = (await mark.boundingBox())!.y;
    await frame.evaluate(mode=>{
      const html = '<body style="padding-top:'+({body:120,root:220,open:320}[mode])+'px"><p>Morning observations</p></body>';
      if (mode === 'open') {
        document.open();
        document.write('<!doctype html>'+html);
        document.close();
      } else {
        const next = new DOMParser().parseFromString(html,'text/html');
        if (mode === 'body') document.body.replaceWith(next.body);
        else document.documentElement.replaceWith(next.documentElement);
      }
    },mode);
    const expected = (await frame.locator('p').boundingBox())!.y;
    assert.ok(Math.abs(expected-top)>8,JSON.stringify({mode,top,expected}));
    await page.waitForFunction(y => {
      const r = document.querySelector('.review-marks rect');
      return r && Math.abs(r.getBoundingClientRect().top-y)<2;
    },expected);
  }
  await frame.locator('p').evaluate(p=>p.textContent='Changed');
  await mark.waitFor({state:'detached'});
  await page.getByText('Repère à revoir').waitFor();
  await frame.locator('p').click();
  await page.locator('.review-draft textarea').waitFor();
  assert.equal(store.writes.length,3);
});
