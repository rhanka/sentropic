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
