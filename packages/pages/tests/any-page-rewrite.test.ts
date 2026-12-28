import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader, raw } from './fixtures/any-page/reader.ts';
import { gestures } from './fixtures/any-page/gestures.ts';

for (const replaceMeasurements of [false,true]) {
  test('changed text loses its pin after the page replaces observers' +
    (replaceMeasurements ? ' and measurements' : ''), async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    const page = await browser.newPage({viewport:{width:1440,height:844}});
    page.setDefaultTimeout(1800);
    // The server runs selection first. Author code runs before the port binds.
    const html = `<p ${replaceMeasurements ? 'id="same"' : ''}>Morning observations</p>
      <script>
        for (const key of ['MutationObserver','ResizeObserver']) {
          window[key].prototype.observe = () => {};
          window[key] = class { observe() {} disconnect() {} };
        }
        if (${replaceMeasurements}) {
          window.requestIdleCallback = window.requestAnimationFrame = () => 0;
          window.getComputedStyle = () => ({display:'none'});
          Document.prototype.createTreeWalker = Document.prototype.elementFromPoint = () => null;
          Element.prototype.getBoundingClientRect = () => new DOMRect();
        }
      </script>`;
    const store = await serveReader(page,'fragment',{html});
    const {select,verify} = gestures(page,'fragment','block',false);
    await select();
    await verify();
    const paragraph = page.frameLocator('iframe.published-page').locator('p');
    await paragraph.evaluate(p=>{
      p.textContent = 'Other observations';
      p.style.marginTop = '180px';
      dispatchEvent(new Event('scroll'));
    });
    await page.getByText('Repère à revoir').waitFor();
    assert.equal(await page.locator('button.st-review-pin, .review-marks rect').count(),0);
    await paragraph.evaluate(p=>p.textContent='Morning observations');
    await page.locator('button.st-review-pin').waitFor();
    assert.equal(store.writes.length,3);
  });
}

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

for (const empty of [true,false]) {
  test('a sibling with zero height keeps the other pins '+(empty?'on load':'on refresh'), async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    const page = await browser.newPage({viewport:{width:1440,height:844}});
    page.setDefaultTimeout(1800);
    const html = `<style></style><p>Morning observations</p><p>${empty?'':'Evening'}</p>`+'<br>'.repeat(130);
    await serveReader(page,'fragment',{html});
    const {select,verify} = gestures(page,'fragment','block',false);
    await select();
    await verify();
    const frame = page.frame({url:raw+'/index.html'})!;
    // CSSOM changes don't trigger a new DOM survey. Move the remaining
    // paragraph as well, so that a stale, unrefreshed mark cannot pass.
    await frame.evaluate(()=>{
      document.styleSheets[0].insertRule('p+p {display:none}');
      document.styleSheets[0].insertRule('p {margin-top:120px}');
      dispatchEvent(new Event('scroll'));
    });
    await page.waitForFunction(top=>Math.abs((document.querySelector('.review-marks rect')
      ?.getBoundingClientRect().top ?? 0)-top)<2,(await frame.locator('p').first().boundingBox())!.y);
    assert.equal(await page.locator('button.st-review-pin').count(),1);
  });
}
