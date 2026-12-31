import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { readPin } from '../core/src/review/anchor.ts';
import type { Tool } from '../shell/svelte/src/selection/port.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader } from './fixtures/any-page/reader.ts';
import { gestures, modes } from './fixtures/any-page/gestures.ts';

const publications = ['strict','focus','rewrite','fragment','long','graphics','frames','shadow','reset','intercept','rtl','print'];
for (const name of publications) {
  test('published HTML ' + name, async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    for (const width of [1440,390]) for (const kind of Object.keys(modes) as Tool[]) {
      await t.test([name,width,kind].join('-'), async t => {
        const touch = width === 390;
        const page = await browser.newPage({viewport:{width,height:844},hasTouch:touch,isMobile:touch});
        t.after(()=>page.close());
        page.setDefaultTimeout(1800);
        const store = await serveReader(page,name);
        const {select,verify} = gestures(page,name,kind,touch);
        await select();
        assert.equal(store.writes.length,3);
        assert.equal(store.comments[0].body.text,name + ' ' + kind);
        const annotation = store.annotations[0];
        const pin = readPin(annotation.visualAnchors[0].shapeId,store.ctx.releaseId);
        assert.equal(pin?.kind,kind);
        await verify();
        assert.equal(store.writes.length,3);
      });
    }
  });
}

test('a click opens the comment when the reader and the page round the frame size differently', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  for (const kind of ['block','text'] as const) await t.test(kind, async t => {
    const page = await browser.newPage({viewport:{width:1366,height:650}});
    t.after(()=>page.close());
    page.setDefaultTimeout(1800);
    const store = await serveReader(page,'strict');
    const {select} = gestures(page,'strict',kind,false);
    await select(async () => {
      const outer = page.locator('iframe.published-page'), inner = page.frameLocator('iframe.published-page').locator('html');
      const apart = async () => {
        await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
        const [width,height] = await outer.evaluate(node=>[node.clientWidth,node.clientHeight]);
        const inside = await inner.evaluate(()=>[innerWidth,innerHeight]);
        return width !== inside[0] || height !== inside[1];
      };
      for (let tenth=1; tenth<20; tenth++) {
        await outer.evaluate((node,cut)=>{
          node.style.setProperty('width',`calc(100% - ${cut}px)`,'important');
          node.style.setProperty('height',`calc(100% - ${cut}px)`,'important');
        },tenth/10);
        if (await apart()) return;
      }
      assert.fail('no frame size is rounded differently: this test proves nothing');
    });
    assert.equal(store.comments[0].body.text,'strict ' + kind);
  });
});
