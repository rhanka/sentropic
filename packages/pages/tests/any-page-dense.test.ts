import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { readPin } from '../core/src/review/anchor.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader, raw } from './fixtures/any-page/reader.ts';
import { gestures, modes } from './fixtures/any-page/gestures.ts';
import { dense } from './fixtures/any-page/dense.ts';
import type { Tool } from '../shell/svelte/src/selection/port.ts';

// Hold the background survey until after posting. The input path must not
// rely on any previous idle time, even for the first gesture on a phone.
async function holdSurvey(page: Page) {
  await page.addInitScript(origin=>{
    if (location.origin !== origin || location.pathname !== '/index.html') return;
    const idle = window.requestIdleCallback;
    window.requestIdleCallback = (callback,options) => {
      if (sessionStorage.getItem('resume')) return idle(callback,options);
      return 0;
    };
  },raw);
}

for (const [kind,bytes,width] of [
  ['text',900000,1440], ['deep',5000000,390], ['table',5000000,390], ['single',900000,1440],
] as const) {
  test('input before idle and safe reload on dense '+kind, async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    const html = dense(kind,bytes);
    assert.equal(Buffer.byteLength(html),bytes);
    for (const tool of Object.keys(modes) as Tool[]) {
      await t.test(tool,async t=>{
        const touch = width===390;
        const page = await browser.newPage({viewport:{width,height:844},hasTouch:touch,isMobile:touch});
        t.after(()=>page.close());
        page.setDefaultTimeout(1800);
        await holdSurvey(page);
        const name = 'dense-'+kind;
        const store = await serveReader(page,name,{html});
        const {select,verify} = gestures(page,name,tool,touch);
        await select();
        assert.equal(store.writes.length,3);
        assert.equal(store.comments[0].body.text,name+' '+tool);
        assert.equal(await page.locator('button.st-review-pin').count(),0);
        await page.frame({url:raw+'/index.html'})!.evaluate(()=>sessionStorage.setItem('resume','yes'));
        await verify();
        assert.equal(store.writes.length,3);
      });
    }
  });
}

test('new comments use the same table grid on selection and reload', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const saved = JSON.parse(await readFile(new URL('./fixtures/any-page/f94acc539f.json',import.meta.url),'utf8'));
  for (const name of Object.keys(saved).filter(n=>n.startsWith('grid '))) {
    await t.test(name,async t=>{
      const page = await browser.newPage({viewport:{width:1440,height:844}});
      t.after(()=>page.close());
      page.setDefaultTimeout(1800);
      const {html,repeat,shape} = saved[name];
      const column = name.endsWith(' column');
      const early = !name.includes('row header');
      if (early) await holdSurvey(page);
      const store = await serveReader(page,name,{html:html.replace('@',repeat[0].repeat(repeat[1]))});
      const expected = readPin(shape,'b0000000-0000-4000-8000-000000000001')!;
      const {open,select,verify} = gestures(page,'dense-grid',expected.kind,false);
      const frame = page.frameLocator('.published-page');
      if (column) {
        await open();
        await page.locator('.review-tools [aria-pressed=true]').waitFor();
        const cell = frame.locator('[data-target]');
        await cell.evaluate(()=>window.focus());
        await cell.hover();
        await page.keyboard.press('Alt+ArrowUp');
        await page.keyboard.press('Alt+ArrowUp');
        await page.keyboard.press('Enter');
        const input = page.locator('.review-draft textarea');
        await input.fill(name);
        await input.press('Control+Enter');
        await input.waitFor({state:'hidden'});
      } else await select();
      assert.equal(store.writes.length,3);
      const pin = readPin(store.annotations[0].visualAnchors[0].shapeId,store.ctx.releaseId)!;
      assert.equal(pin.elements[0].role,expected.elements[0].role);
      assert.deepEqual(pin.elements[0].table,expected.elements[0].table);
      if (early) await frame.locator('body').evaluate(()=>sessionStorage.setItem('resume','yes'));
      if (!column) return verify();
      await page.reload();
      await page.locator('button.st-review-pin').click();
      await page.getByText(name,{exact:true}).waitFor();
      const table = (await frame.locator('table').boundingBox())!;
      const cell = (await frame.locator('[data-target]').boundingBox())!;
      const mark = page.locator('.review-marks rect');
      await mark.waitFor();
      const box = (await mark.boundingBox())!;
      assert.ok(Math.abs(box.x-cell.x)<2 && Math.abs(box.width-cell.width)<2);
      assert.ok(Math.abs(box.y-table.y)<2 && Math.abs(box.height-table.height)<2);
    });
  }
});

test('new block labels survive hidden children beyond the local visit limit', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  for (const count of [8191,8192,8193]) {
    const page = await browser.newPage({viewport:{width:1440,height:844}});
    page.setDefaultTimeout(1800);
    await holdSurvey(page);
    const html = '<section data-target aria-label="Report" style="text-transform:uppercase">'+
      '<span hidden></span>'.repeat(count)+'Morning</section>';
    const store = await serveReader(page,'hidden',{html});
    const {select,verify} = gestures(page,'dense-hidden','block',false);
    await select();
    const pin = readPin(store.annotations[0].visualAnchors[0].shapeId,store.ctx.releaseId)!;
    assert.equal(pin.elements[0].text,'MORNING',String(count));
    await page.frame({url:raw+'/index.html'})!.evaluate(()=>sessionStorage.setItem('resume','yes'));
    await verify();
    await page.close();
  }
});

test('a pick inside 5,000 scripted wrappers stops early and leaves the next pick usable', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:844}});
  page.setDefaultTimeout(1800);
  await holdSurvey(page);
  await page.addInitScript(()=>{
    const style = window.getComputedStyle;
    const stats = Object.assign(window,{visits:0});
    window.getComputedStyle = (node,pseudo)=>{
      if (node.localName==='span') stats.visits++;
      return style(node,pseudo);
    };
  });
  const html = `<p>Shallow</p><script>
    let node = document.createElement('p');
    node.textContent = 'Deep';
    node.id = 'deep';
    for (let i=0;i<5000;i++) {
      const wrap = document.createElement('span');
      wrap.style.display = 'contents';
      wrap.append(node);
      node = wrap;
    }
    document.body.append(node);
  </script>`;
  const store = await serveReader(page,'wrappers',{html});
  await gestures(page,'wrappers','block',false).open();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  const frame = page.frame({url:raw+'/index.html'})!;
  const box = (await frame.locator('#deep').boundingBox())!;
  await page.mouse.click(box.x+20,box.y+box.height/2);
  const visits = await frame.evaluate(()=>Number(Reflect.get(window,'visits')));
  t.diagnostic(`Visited ${visits} wrappers during the move and click`);
  assert.ok(visits < 600);
  await page.getByText('Sélectionnez une zone plus précise.').waitFor();
  assert.equal(await page.locator('.review-draft').count(),0);
  await frame.getByText('Shallow').click();
  await page.locator('.review-draft textarea').waitFor();
  assert.equal(store.writes.length,0);
});

test('a mouse drag still quotes multiple words before the first idle callback', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:844}});
  page.setDefaultTimeout(1800);
  await holdSurvey(page);
  const store = await serveReader(page,'dense-text',{html:dense('text',900000)});
  await gestures(page,'dense-text','text',false).open();
  await page.getByRole('button',{name:'Texte',exact:true}).click();
  const target = page.frameLocator('iframe.published-page').locator('[data-target]');
  await target.evaluate(p=>p.scrollIntoView({block:'center'}));
  const box = (await target.boundingBox())!;
  const width = await target.evaluate(p=>{
    const range = document.createRange();
    range.setStart(p.firstChild!,0);
    range.setEnd(p.firstChild!,'Morning observations'.length);
    return range.getBoundingClientRect().width;
  });
  await page.mouse.move(box.x+1,box.y+10);
  await page.mouse.down();
  await page.mouse.move(box.x+width-1,box.y+10,{steps:4});
  await page.mouse.up();
  await page.locator('.review-draft .quote').getByText('Morning observations').waitFor();
  assert.equal(store.writes.length,0);
});

test('a duplicate beyond the first slice leaves the thread in the list without a pin', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:844}});
  const paragraph = '<p id="repeated">Morning observations</p>';
  const store = await serveReader(page,'duplicate',{html:paragraph+'<p>Filler</p>'.repeat(1200)+paragraph});
  const {select,open} = gestures(page,'duplicate','block',false);
  await select();
  await page.addInitScript(()=>{
    if (window!==top) return;
    new MutationObserver(()=>{
      if (document.querySelector('button.st-review-pin')) document.documentElement.dataset.misplaced = 'yes';
    }).observe(document,{subtree:true,childList:true});
  });
  await page.reload();
  await open();
  const summary = page.locator('.summary');
  await summary.getByText('Repère à revoir').waitFor();
  await summary.getByText('duplicate block',{exact:true}).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-misplaced'),null);
  assert.equal(store.writes.length,3);
});
