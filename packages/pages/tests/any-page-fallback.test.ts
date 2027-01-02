import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { decodeAnchor, resolveBlockTarget } from '@sentropic/design-system-review-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { raw, serveReader } from './fixtures/any-page/reader.ts';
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

test('the real retry can bind after five seconds without showing a failure', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  await page.clock.install();
  await page.addInitScript(origin=>{
    if (location.origin!==origin || location.pathname!=='/index.html') return;
    let attempts=0;
    window.addEventListener('message',event=>{
      if (event.data?.kind!=='hello') return;
      document.body.dataset.attempts=String(++attempts);
      if (attempts===1) event.stopImmediatePropagation();
    },true);
    // Hold the genuine port acknowledgement, leaving its contents intact.
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function(this:MessagePort,...args:unknown[]) {
      if (typeof args[0]==='string' && args[0].startsWith('{"type":"ack"')) {
        document.body.dataset.ack='waiting';
        setTimeout(()=>Reflect.apply(post,this,args),2200);
      } else Reflect.apply(post,this,args);
    };
  },raw);
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('iframe.published-page');
  await frame.locator('body[data-attempts="1"]').waitFor();
  await page.clock.fastForward(3000);
  await frame.locator('body[data-attempts="2"][data-ack="waiting"]').waitFor();
  await page.clock.fastForward(1600);
  assert.equal(await page.locator('.reader-agent-missing').count(),0);
  await page.clock.fastForward(750);
  await gestures(page,'fragment','block',false).open();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').click();
  await page.locator('.review-draft textarea').waitFor();
  assert.equal(await page.locator('.reader-agent-missing').count(),0);
  assert.equal(store.writes.length,0);
});

test('a phone reader can post to the whole page before frame load or the failure notice', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  page.setDefaultTimeout(1800);
  const request = page.waitForRequest(raw+'/_reader/selection.js');
  let release!: () => void;
  const resume = new Promise<void>(resolve=>release=resolve);
  const store = await serveReader(page,'fragment',{stallFirst:'selection',resume});
  await request;
  const button = page.getByRole('button',{name:'Commentaires, 0 fil ouvert'});
  await button.waitFor();
  const frame = page.frame({url:raw+'/index.html'})!;
  const width = await frame.evaluate(()=>innerWidth);
  await button.tap();
  const panel = page.locator('.st-review-panel');
  await page.locator('.review-tools').getByRole('status').filter({hasText:'La sélection se charge.'}).waitFor();
  await panel.getByRole('textbox',{name:'Page entière'}).fill('Before load');
  await panel.getByRole('button',{name:'Publier',exact:true}).tap();
  await panel.getByText('Before load',{exact:true}).waitFor();
  assert.equal(await frame.evaluate(()=>document.readyState),'loading');
  assert.equal(await page.locator('.reader-agent-missing').count(),0);
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
  release();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  assert.equal(await panel.getByText('Before load',{exact:true}).count(),1);
  assert.equal(await frame.evaluate(()=>innerWidth),width,'the first pin must not reflow the page');
});

test('a late bind keeps the focused whole-page draft beside the four tools', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:844}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  let release!: () => void;
  const resume = new Promise<void>(resolve=>release=resolve);
  const request = page.waitForRequest(raw+'/_reader/selection.js');
  const store = await serveReader(page,'fragment',{stallFirst:'selection',resume});
  await request;
  await page.clock.fastForward(4000);
  await gestures(page,'fragment','block',false).open();
  const panel = page.locator('.st-review-panel');
  const input = panel.getByRole('textbox',{name:'Page entière'});
  await input.fill('Still writing');
  await input.press('ArrowLeft');
  const original = await input.elementHandle();
  release();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  assert.ok(await original.evaluate(el=>el===document.activeElement && el.isConnected));
  assert.equal(await input.inputValue(),'Still writing');
  assert.equal(await input.evaluate(el=>(el as HTMLTextAreaElement).selectionStart),12);
  const tools = page.locator('.review-tools button:enabled');
  assert.equal(await tools.count(),4);
  for (const button of await tools.all()) {
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),'true');
  }
  assert.equal(store.writes.length,0);
  await panel.getByRole('button',{name:'Publier',exact:true}).click();
  await panel.getByText('Still writing',{exact:true}).waitFor();
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
});

for (const tool of ['agent','selection'] as const) {
  test('a stalled ' + tool + ' script allows a page comment and a frame reload before load', async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(1800);
    await page.clock.install();
    let contexts = 0;
    page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/context')) contexts++; });
    const request = page.waitForRequest(raw+'/_reader/'+tool+'.js');
    const store = await serveReader(page,'intercept',{stallFirst:tool});
    await request;
    const frame = page.frame({url:raw+'/index.html'})!;
    const blocked = () => frame.evaluate(()=>document.readyState==='loading' && !document.body);
    assert.ok(await blocked());
    const notice = page.getByText('La sélection est indisponible sur cette page.');
    await page.clock.fastForward(4000);
    await notice.waitFor();
    const reload = page.getByRole('button',{name:'Recharger'});
    await reload.waitFor();
    await page.getByRole('button',{name:/^Commentaires, 0/}).click();
    const panel = page.locator('.st-review-panel');
    const input = panel.getByRole('textbox');
    await input.fill('About the whole page');
    assert.equal(await page.locator('.review-tools button:disabled').count(),4);
    await page.clock.fastForward(40_000);
    await page.locator('main[data-reader-state="reading-2"]').waitFor();
    assert.ok(await notice.isVisible());
    assert.equal(await input.inputValue(),'About the whole page');
    await panel.getByRole('button',{name:'Publier',exact:true}).click();
    await panel.getByText('About the whole page').waitFor();
    assert.ok(await blocked());
    assert.equal(store.writes.length,3);
    const {anchor} = store.annotations[0].visualAnchors[0];
    assert.equal(anchor.kind,'ui');
    assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
    await reload.click();
    await page.frameLocator('iframe.published-page').getByText('Morning observations').waitFor();
    await notice.waitFor({state:'hidden'});
    await page.locator('.review-tools [aria-pressed=true]').waitFor();
    assert.equal(contexts,1);
    assert.equal(store.writes.length,3);
  });
}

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
    const banner = page.locator('.reader-agent-missing');
    const dismiss = banner.getByRole('button',{name:touch ? 'Close' : 'Fermer',exact:true});
    if (touch) await dismiss.tap();
    else await dismiss.click();
    await banner.waitFor({state:'detached'});
    const status = page.locator('.review-tools').getByRole('status');
    assert.equal(await status.count(),1);
    assert.deepEqual(await status.evaluate(n=>{
      const {width,height} = n.getBoundingClientRect();
      return [width,height];
    }),[1,1]);
    assert.equal(await status.textContent(),touch
      ? 'Selection is unavailable. New comments apply to the whole page.'
      : 'La sélection est indisponible. Les nouveaux commentaires portent sur la page entière.');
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

for (const width of [390,1440]) for (const locale of ['fr','en']) {
  test('a failed pick offers a whole-page comment on request at '+width+' in '+locale, async t => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(()=>browser.close());
    const touch = width === 390, fr = locale === 'fr';
    const page = await browser.newPage({viewport:{width,height:844},hasTouch:touch,isMobile:touch});
    page.setDefaultTimeout(1800);
    await page.addInitScript(lang=>localStorage.setItem('locale',lang),locale);
    const html = '<p id="'+'a'.repeat(161)+'">Invalid metadata</p><span>No block</span>'+
      '<span>'.repeat(257)+'<p>Too deep</p>'+'</span>'.repeat(257)+'<p>Good block</p>';
    const store = await serveReader(page,'failed-pick',{html});
    const frame = page.frameLocator('.published-page');
    const tools = page.locator('.review-tools');
    const label = fr ? 'Page entière' : 'Whole page';
    const choice = tools.getByRole('button',{name:label});
    const input = page.getByRole('textbox',{name:label});
    const panel = page.locator('.st-review-panel');
    await page.locator('.review-marks').waitFor();
    await page.getByRole('button',{name:fr ? /^Commentaires, 0/ : /^Comments, 0/}).click();
    await tools.locator('[aria-pressed=true]').waitFor();
    assert.equal(await choice.count(),0);
    const pick = (name:string) => touch ? frame.getByText(name).tap() : frame.getByText(name).click();
    await pick('Invalid metadata');
    await tools.getByText(fr ? 'Sélectionne une zone plus précise.' : 'Select a smaller area.').waitFor();
    await choice.waitFor();
    assert.equal(await page.getByRole('textbox').count(),0);
    if (touch) await choice.tap();
    else {
      await page.keyboard.press('Shift+Tab');
      assert.ok(await choice.evaluate(el=>el===document.activeElement));
      await page.keyboard.press('Enter');
    }
    await input.waitFor();
    assert.ok(await input.evaluate(el=>el===document.activeElement));
    await panel.getByText(label,{exact:true}).waitFor();
    await input.fill('Keep this draft');
    const original = await input.elementHandle();
    for (const target of ['No block','Too deep']) {
      await tools.locator('[aria-pressed=true]').click();
      await choice.waitFor({state:'hidden'});
      await pick(target);
      await choice.waitFor();
      assert.ok(await original.evaluate(el=>el.isConnected));
      assert.equal(await input.inputValue(),'Keep this draft');
    }
    assert.equal(store.writes.length,0);
    await panel.getByRole('button',{name:fr ? 'Publier' : 'Post',exact:true}).click();
    await panel.getByText('Keep this draft',{exact:true}).waitFor();
    const {anchor} = store.annotations[0].visualAnchors[0];
    assert.equal(anchor.kind,'ui');
    assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
    await pick('Invalid metadata');
    await choice.waitFor();
    await pick('Good block');
    await page.locator('.review-draft').getByText(/Good block/).waitFor();
    assert.equal(await choice.count(),0);
    assert.equal(await input.count(),0);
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

test('a second pick replaces an untouched choice and cannot move a typed draft', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const store = await serveReader(page,'choice',{html:
    '<p>First choice</p><p>Second choice</p><p>Third choice</p>'});
  await page.locator('.review-marks').waitFor();
  await page.getByRole('button',{name:/^Commentaires,/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  const paragraphs = page.frameLocator('.published-page').locator('p');
  await paragraphs.nth(0).click();
  await page.locator(".review-draft .quote").filter({hasText:"First choice"}).waitFor();
  await paragraphs.nth(1).click();
  const quote = page.locator('.review-draft .quote');
  await quote.filter({hasText:'Second choice'}).waitFor();
  const input = page.locator('.review-draft textarea');
  await input.fill('Keep this text');
  await paragraphs.nth(2).click();
  await paragraphs.nth(1).evaluate(n=>n.remove());
  await page.locator('.review-draft').getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Keep this text'}).waitFor();
  assert.match(await page.locator('.summary .quote').innerText(),/Second choice/);
  assert.equal(store.writes.length,3);
});

test('a nested text tap reports recovery and the page pin ignores an inert root', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const store = await serveReader(page,'nested',{html:
    '<meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<script type="application/json" data-focus-document>{}</script>'+
    '<iframe sandbox srcdoc="&lt;p&gt;Nested text&lt;/p&gt;"></iframe>'});
  const open = async () => {
    await page.locator('.review-marks').waitFor();
    await page.getByRole('button',{name:/^Commentaires,/}).tap();
    await page.locator('.review-tools [aria-pressed=true]').waitFor();
  };
  await open();
  await page.locator('.review-tools').getByRole('button',{name:'Texte',exact:true}).tap();
  const frame = await page.frameLocator('.published-page').locator('iframe').boundingBox();
  assert.ok(frame);
  await page.touchscreen.tap(frame.x+30,frame.y+25);
  await page.locator('.review-tools [role=status]').filter({hasText:'Page entière'}).waitFor();
  await page.locator('.whole-page').tap();
  await page.locator('.review-entry textarea').fill('Entire release');
  await page.getByRole('button',{name:'Publier',exact:true}).tap();
  await page.locator('.summary').filter({hasText:'Entire release'}).waitFor();
  await page.locator('button.st-review-pin').waitFor();
  await page.reload();
  await open();
  await page.locator('button.st-review-pin').waitFor();
  assert.equal(store.writes.length,3);
});

test('a comment sent while the listing is refused stays visible, without a reload', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  page.setDefaultTimeout(1800);
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{refuse:true});
    window.fetch = (input,init) => state.refuse && String(input).includes('/threads/by-resource')
      ? Promise.resolve(Response.json({code:'comments_unavailable'},{status:503}))
      : send(input,init);
  });
  const store = await serveReader(page,'fragment');
  await page.getByText('Les commentaires n’ont pas pu être chargés.').waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).tap();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().tap();
  const draft = page.locator('.review-draft');
  await draft.getByRole('button',{name:'Commenter',exact:true}).tap();
  await draft.getByRole('textbox').fill('Kept');
  await draft.getByRole('button',{name:'Publier',exact:true}).tap();
  const saved = page.locator('.summary').filter({hasText:'Kept'});
  await saved.waitFor();
  await page.evaluate(()=>Object.assign(window,{refuse:false}));
  await page.getByRole('button',{name:'Réessayer'}).tap();
  await page.getByRole('button',{name:/^Commentaires, 1/}).waitFor();
  assert.equal(await saved.count(),1);
  assert.equal(store.writes.length,3);
});

test('after a failed listing following an unconfirmed edit, a new comment asks again and the warning stays', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{refuse:false,lists:0});
    window.fetch = async (input,init) => {
      if (state.refuse && String(input).includes('/threads/by-resource')) {
        state.lists++;
        return Promise.resolve(Response.json({code:'comments_unavailable'},{status:503}));
      }
      const response = await send(input,init);
      if (state.refuse && init?.method === 'POST' && String(input).endsWith('/revisions') && response.ok)
        return Response.json({});
      return response;
    };
  });
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  const draft = page.locator('.review-draft');
  await draft.getByRole('textbox').fill('First kept');
  await draft.getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'First kept'}).waitFor();
  assert.equal(store.writes.length,3);
  await page.evaluate(()=>Object.assign(window,{refuse:true}));
  await page.locator('.summary').filter({hasText:'First kept'}).click();
  await page.getByRole('button',{name:'Modifier le commentaire'}).click();
  await page.getByRole('textbox',{name:'Modifier le commentaire'}).fill('First edited');
  await page.getByRole('button',{name:'Enregistrer',exact:true}).click();
  await page.getByRole('button',{name:'Réessayer'}).waitFor();
  // A failed listing is asked twice, so only the growth after the reply proves one.
  const before = await page.evaluate(() => (window as unknown as {lists:number}).lists);
  await page.locator('.reply textarea').fill('Second kept');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  await page.getByRole('button',{name:'Réessayer'}).waitFor();
  await page.getByText('Second kept',{exact:true}).waitFor();
  for (let i=0;i<40;i++) {
    if (await page.evaluate(() => (window as unknown as {lists:number}).lists) > before) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await page.evaluate(() => (window as unknown as {lists:number}).lists) > before,
    'the reply asked for a new listing instead of trusting its receipt');
  assert.equal(store.writes.length,5);
});

async function publishedFrame(page: import('playwright-core').Page) {
  const frame = page.frame({url: raw + '/index.html'});
  if (frame) return frame;
  return page.waitForEvent('framenavigated', navigated => navigated.url() === raw + '/index.html');
}

async function postBlockNote(page: import('playwright-core').Page, text: string) {
  const draft = page.locator('.review-draft');
  await draft.getByRole('textbox').fill(text);
  await draft.getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:text}).waitFor();
}

test('a reply draft survives tapping another block and returns to its thread', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  await postBlockNote(page,'First note');
  await page.locator('.summary').filter({hasText:'First note'}).click();
  const reply = page.locator('.reply textarea');
  await reply.fill('Unsent reply about the water level.');
  await frame.getByText('Field notes').click();
  const draft = page.locator('.review-draft');
  await draft.waitFor();
  assert.equal(await draft.getByRole('textbox').inputValue(),'');
  await draft.getByRole('textbox').fill('Unsent block note');
  await draft.getByRole('button',{name:'Fermer',exact:true}).click();
  await page.locator('.review-draft').waitFor({state:'detached'});
  await frame.getByText('Field notes').click();
  assert.equal(await page.locator('.review-draft').getByRole('textbox').inputValue(),'Unsent block note',
    'closing the dialog kept its text for the same block');
  await page.locator('.review-draft').getByRole('button',{name:'Fermer',exact:true}).click();
  await page.locator('.review-draft').waitFor({state:'detached'});
  await page.locator('.summary').filter({hasText:'First note'}).click();
  assert.equal(await page.locator('.reply textarea').inputValue(),'Unsent reply about the water level.');
  assert.equal(store.writes.length,3);
});

test('a reply draft survives tapping another pin and returns to its thread', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  await postBlockNote(page,'Note one');
  await frame.getByText('Field notes').click();
  await postBlockNote(page,'Note two');
  assert.equal(store.writes.length,6);
  const pins = page.locator('button.st-review-pin');
  await pins.nth(1).waitFor();
  await page.locator('.summary').filter({hasText:'Note one'}).click();
  await page.locator('.reply textarea').fill('Draft for one');
  await pins.nth(1).evaluate((el: HTMLElement)=>el.click());
  assert.equal(await page.locator('.reply textarea').inputValue(),'');
  await page.getByRole('button',{name:'Tous les fils'}).click();
  await page.locator('.summary').filter({hasText:'Note one'}).click();
  assert.equal(await page.locator('.reply textarea').inputValue(),'Draft for one');
  assert.equal(store.writes.length,6);
});

test('a reply draft stays in its field across a republication', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  await postBlockNote(page,'First note');
  await page.locator('.summary').filter({hasText:'First note'}).click();
  const reply = page.locator('.reply textarea');
  await reply.click();
  await reply.fill('Written before republication');
  store.replace('<h1>Field notes</h1><p>Morning observations</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  await page.locator('.st-review-panel').waitFor();
  for (let i=0;i<30;i++) {
    if (await reply.inputValue().catch(()=>'') === 'Written before republication') break;
    await page.clock.fastForward(500);
  }
  assert.equal(await reply.inputValue(),'Written before republication');
  await page.locator('.reply textarea:focus').waitFor();
  assert.ok(await reply.evaluate((el: HTMLTextAreaElement)=>el===document.activeElement),
    'the reply field kept the focus');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  await page.getByText('Written before republication',{exact:true}).waitFor();
  assert.equal(store.writes.length,4);
});

test('a block draft reopens on its block after a republication', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  const box = page.locator('.review-draft textarea');
  await box.click();
  await box.fill('Block draft before republication');
  store.replace('<h1>Field notes</h1><p>Morning observations</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  await page.locator('.review-draft').waitFor();
  for (let i=0;i<30;i++) {
    if (await box.inputValue().catch(()=>'') === 'Block draft before republication') break;
    await page.clock.fastForward(500);
  }
  assert.equal(await box.inputValue(),'Block draft before republication');
  await page.locator('.review-draft textarea:focus').waitFor();
  assert.ok(await box.evaluate((el: HTMLTextAreaElement)=>el===document.activeElement),
    'the block draft kept the focus');
  await page.getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Block draft before republication'}).waitFor();
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.equal(decodeAnchor(anchor.surfaceKey)?.v, store.ctx.releaseId);
});

test('a block draft whose block is gone is offered on the whole page', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await page.locator('.review-draft textarea').fill('Draft for a vanished block');
  store.replace();
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  const orphan = page.locator('.review-orphan');
  for (let i=0;i<30;i++) {
    if (await orphan.count()) break;
    await page.clock.fastForward(500);
  }
  await orphan.waitFor();
  assert.match(await orphan.textContent() ?? '',/Ton brouillon est conservé/);
  assert.match(await orphan.textContent() ?? '',/Draft for a vanished block/);
  await page.getByRole('button',{name:'Déplacer sur la page entière'}).click();
  const entry = page.locator('.st-review-panel').getByRole('textbox',{name:'Page entière'});
  assert.equal(await entry.inputValue(),'Draft for a vanished block');
  await page.locator('.st-review-panel').getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Draft for a vanished block'}).waitFor();
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
});

test('a whole-page comment keeps its pin after a republication', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const html = '<p id="'+'a'.repeat(161)+'">Invalid metadata</p><p>Good block</p>';
  const store = await serveReader(page,'failed-pick',{html});
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.getByText('Invalid metadata').click();
  const choice = page.getByRole('button',{name:'Page entière'});
  await choice.waitFor();
  await choice.click();
  const input = page.getByRole('textbox',{name:'Page entière'});
  await input.fill('Whole page note');
  await page.getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Whole page note'}).waitFor();
  assert.equal(store.writes.length,3);
  store.replace('<p>Changed entirely</p>');
  await page.reload();
  await page.getByRole('button',{name:/^Commentaires,/}).click();
  const summary = page.locator('.st-review-panel .summary').filter({hasText:'Whole page note'});
  await summary.waitFor();
  await summary.getByText('Page entière',{exact:true}).waitFor();
  assert.equal(await summary.getByText(/Repère à revoir/).count(),0);
  await page.locator('button.st-review-pin').waitFor();
  await summary.click();
  await page.getByText('Whole page note',{exact:true}).waitFor();
  assert.equal(await page.locator('.reply textarea').count(),1,
    'the whole-page thread still takes a reply after the republication');
});

test('a reply sent while a listing is still running asks for a listing again', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{refuse:false,hold:false,lists:0,all:0,releaseList:null as null|(()=>void)});
    window.fetch = async (input,init) => {
      const url = String(input);
      if (!url.includes('/threads/by-resource')) {
        const response = await send(input,init);
        if (state.refuse && init?.method === 'POST' && url.endsWith('/revisions') && response.ok)
          return Response.json({});
        return response;
      }
      state.all++;
      if (state.refuse) {
        state.lists++;
        return Response.json({code:'comments_unavailable'},{status:503});
      }
      if (state.hold) {
        state.hold = false;
        state.lists++;
        const response = await send(input,init);
        const body = await response.clone().text();
        await new Promise<void>((resolve)=>{ state.releaseList = resolve; });
        return new Response(body,{status:response.status,headers:response.headers});
      }
      return send(input,init);
    };
  });
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await postBlockNote(page,'First kept');
  await page.evaluate(()=>Object.assign(window,{refuse:true}));
  await page.locator('.summary').filter({hasText:'First kept'}).click();
  await page.getByRole('button',{name:'Modifier le commentaire'}).click();
  await page.getByRole('textbox',{name:'Modifier le commentaire'}).fill('First edited');
  await page.getByRole('button',{name:'Enregistrer',exact:true}).click();
  await page.getByRole('button',{name:'Réessayer'}).waitFor();
  await page.evaluate(()=>Object.assign(window,{refuse:false,hold:true}));
  await page.getByRole('button',{name:'Réessayer'}).click();
  for (let i=0;i<40;i++) {
    if (await page.evaluate(() => typeof (window as unknown as {releaseList:unknown}).releaseList === 'function')) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await page.evaluate(() => typeof (window as unknown as {releaseList:unknown}).releaseList === 'function'),
    'the retry listing is held');
  const before = await page.evaluate(() => (window as unknown as {all:number}).all);
  await page.locator('.reply textarea').fill('Second kept');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  await page.evaluate(() => (window as unknown as {releaseList: (()=>void)|null}).releaseList?.());
  await page.getByText('Second kept',{exact:true}).waitFor();
  for (let i=0;i<40;i++) {
    if (await page.evaluate(() => (window as unknown as {all:number}).all) > before) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await page.evaluate(() => (window as unknown as {all:number}).all) > before,
    'the reply asked for a listing again');
  assert.equal(await page.locator('.st-review-panel').getByText('Second kept',{exact:true}).count(),1);
  assert.equal(store.writes.length,5);
});

test('a lost write is not forgotten by a listing that started before it', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{refuse:false,hold:false,lose:false,lists:0,all:0,releaseList:null as null|(()=>void)});
    window.fetch = async (input,init) => {
      const url = String(input);
      if (url.includes('/threads/by-resource')) {
        state.all++;
        if (state.refuse) {
          state.lists++;
          return Response.json({code:'comments_unavailable'},{status:503});
        }
        if (state.hold) {
          state.hold = false;
          state.lists++;
          const response = await send(input,init);
          const body = await response.clone().text();
          await new Promise<void>((resolve)=>{ state.releaseList = resolve; });
          return new Response(body,{status:response.status,headers:response.headers});
        }
      }
      if (state.lose && init?.method === 'POST') {
        state.lose = false;
        await send(input,init);
        throw new TypeError('connection lost');
      }
      const response = await send(input,init);
      if (state.refuse && init?.method === 'POST' && url.endsWith('/revisions') && response.ok)
        return Response.json({});
      return response;
    };
  });
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await postBlockNote(page,'First kept');
  await page.evaluate(()=>Object.assign(window,{refuse:true}));
  await page.locator('.summary').filter({hasText:'First kept'}).click();
  await page.getByRole('button',{name:'Modifier le commentaire'}).click();
  await page.getByRole('textbox',{name:'Modifier le commentaire'}).fill('First edited');
  await page.getByRole('button',{name:'Enregistrer',exact:true}).click();
  await page.getByRole('button',{name:'Réessayer'}).waitFor();
  await page.evaluate(()=>Object.assign(window,{refuse:false,hold:true}));
  await page.getByRole('button',{name:'Réessayer'}).click();
  for (let i=0;i<40;i++) {
    if (await page.evaluate(() => typeof (window as unknown as {releaseList:unknown}).releaseList === 'function')) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await page.evaluate(() => typeof (window as unknown as {releaseList:unknown}).releaseList === 'function'),
    'the retry listing is held');
  await page.evaluate(()=>Object.assign(window,{lose:true}));
  await page.locator('.reply textarea').fill('Lost reply original');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  await page.locator('.reply').getByRole('alert').waitFor();
  await page.getByText('Lost reply original',{exact:true}).waitFor();
  await page.evaluate(() => (window as unknown as {releaseList: (()=>void)|null}).releaseList?.());
  await page.locator('.reply textarea').fill('Corrected reply');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  await page.getByText('Lost reply original',{exact:true}).waitFor();
  await page.locator('.st-review-panel').getByText('Corrected reply',{exact:true}).waitFor();
  assert.equal(await page.locator('.st-review-panel').getByText('Lost reply original',{exact:true}).count(),1);
  assert.equal(await page.locator('.st-review-panel').getByText('Corrected reply',{exact:true}).count(),1);
  assert.equal(store.writes.length,6);
});

test('a send answered across a republication asks the new release for a listing', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{holdPost:false,lists:0,releasePost:null as null|(()=>void)});
    window.fetch = async (input,init) => {
      if (String(input).includes('/threads/by-resource')) state.lists++;
      if (state.holdPost && init?.method === 'POST') {
        state.holdPost = false;
        const response = await send(input,init);
        const body = await response.clone().text();
        await new Promise<void>((resolve)=>{ state.releasePost = resolve; });
        return new Response(body,{status:response.status,headers:response.headers});
      }
      return send(input,init);
    };
  });
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await postBlockNote(page,'First kept');
  await page.locator('.summary').filter({hasText:'First kept'}).click();
  await page.evaluate(()=>Object.assign(window,{holdPost:true}));
  await page.locator('.reply textarea').fill('Across the release');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  for (let i=0;i<40;i++) {
    if (await page.evaluate(() => typeof (window as unknown as {releasePost:unknown}).releasePost === 'function')) break;
    await page.waitForTimeout(25);
  }
  const gateAnswer = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/reader-gate' && response.status() === 200);
  store.replace('<h1>Field notes</h1><p>Morning observations</p>');
  const before = await page.evaluate(() => (window as unknown as {lists:number}).lists);
  await page.clock.fastForward(40_000);
  await gateAnswer;
  await page.clock.fastForward(200);
  assert.equal(await page.locator('main[data-reader-state="reading-1"]').count(),1,
    'the new version waits for the send in flight');
  await page.evaluate(() => (window as unknown as {releasePost: (()=>void)|null}).releasePost?.());
  for (let i=0;i<40;i++) {
    if (await page.locator('.reply textarea').inputValue().catch(()=>'') === '') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await page.locator('.reply textarea').inputValue(),'',
    'the sending field was emptied by its own answer');
  await page.clock.fastForward(1_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<30;i++) {
    if (await page.evaluate(() => (window as unknown as {lists:number}).lists) > before) break;
    await page.clock.fastForward(500);
  }
  assert.ok(await page.evaluate(() => (window as unknown as {lists:number}).lists) > before,
    'the new release listed again after the held answer');
  await page.getByText('First kept',{exact:true}).waitFor();
  assert.equal(await page.locator('.st-review-panel').getByText('Across the release',{exact:true}).count(),1,
    'the reply is listed once in the new release');
  assert.equal(store.writes.length,4);
});

test('close, escape, a page tap and a pin tap do not drop a reply being sent', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{holdPost:false,releasePost:null as null|(()=>void)});
    window.fetch = async (input,init) => {
      if (state.holdPost && init?.method === 'POST') {
        state.holdPost = false;
        const response = await send(input,init);
        const body = await response.clone().text();
        await new Promise<void>((resolve)=>{ state.releasePost = resolve; });
        return new Response(body,{status:response.status,headers:response.headers});
      }
      return send(input,init);
    };
  });
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await postBlockNote(page,'First kept');
  await page.frameLocator('.published-page').getByText('Field notes').click();
  await postBlockNote(page,'Second kept');
  const pins = page.locator('button.st-review-pin');
  await pins.nth(1).waitFor();
  await page.locator('.summary').filter({hasText:'First kept'}).click();
  await page.evaluate(()=>Object.assign(window,{holdPost:true}));
  await page.locator('.reply textarea').fill('Sending reply');
  await page.getByRole('button',{name:'Répondre',exact:true}).click();
  const close = page.locator('.st-review-panel header').getByRole('button',{name:/^Fermer/});
  for (let i=0;i<40;i++) {
    if (await close.isDisabled().catch(()=>false)) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await close.isDisabled(),'the panel close waits for the send');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.reply textarea').count(),1);
  await page.frameLocator('.published-page').locator('p').first().click();
  for (let i=0;i<8;i++) await page.waitForTimeout(100);
  assert.equal(await page.locator('.review-draft').count(),0,'a page tap cannot start a comment while the reply is sending');
  assert.equal(await page.locator('.reply textarea').count(),1);
  await pins.nth(1).evaluate((el: HTMLElement)=>el.click());
  for (let i=0;i<8;i++) await page.waitForTimeout(100);
  assert.equal(await page.locator('.reply textarea').count(),1,'a pin tap cannot leave the thread while the reply is sending');
  assert.equal(await page.locator('.reply textarea').inputValue(),'Sending reply');
  await page.evaluate(() => (window as unknown as {releasePost: (()=>void)|null}).releasePost?.());
  await page.getByText('Sending reply',{exact:true}).waitFor();
  assert.equal(await page.locator('.st-review-panel').getByText('Sending reply',{exact:true}).count(),1);
  assert.equal(await page.locator('.reply textarea').inputValue(),'',
    'the answer emptied the field it started from, not a recreated one');
  assert.equal(store.writes.length,7);
});

test('a replaced MutationObserver does not stop block picks', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const html = '<p>Morning observations</p>' +
    '<iframe title="Forecast" width="270" height="126" srcdoc="<p>Nested forecast</p><script>addEventListener(\'click\',()=>document.body.setAttribute(\'data-clicked\',\'1\'))</script>"></iframe>' +
    '<script>document.addEventListener(\'DOMContentLoaded\',()=>{window.MutationObserver=class{constructor(){throw new Error("replaced");}};});</script>';
  const store = await serveReader(page,'fragment',{html});
  const frame = await publishedFrame(page);
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await page.locator('.review-draft').waitFor();
  await postBlockNote(page,'Observer note');
  assert.equal(store.writes.length,3);
  // The genuine observer also watches style attributes: rewriting the
  // routed frame's style must re-route its taps even though the page
  // replaced the global MutationObserver after the capture bound it.
  // Without the attribute watch the tap reaches the nested document.
  const tools = page.locator('.review-tools');
  await tools.getByRole('button',{name:'Texte',exact:true}).click();
  await frame.evaluate(()=>document.querySelector('iframe')?.setAttribute('style','border:0'));
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  const box = await frame.locator('iframe').boundingBox();
  assert.ok(box);
  await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
  await tools.getByText('Sélectionne une zone plus précise.').waitFor();
  assert.equal(await frame.locator('iframe').evaluate(el=>el.style.pointerEvents),'none',
    'the rewritten frame was re-routed by the genuine observer');
});

test('a style rewrite on a routed frame keeps text taps routed', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const html = '<p>Morning observations</p>' +
    '<iframe title="Forecast" width="270" height="126" srcdoc="<p>Nested forecast</p><script>addEventListener(\'click\',()=>document.body.setAttribute(\'data-clicked\',\'1\'))</script>"></iframe>';
  await serveReader(page,'fragment',{html});
  const frame = await publishedFrame(page);
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  const tools = page.locator('.review-tools');
  await tools.locator('[aria-pressed=true]').waitFor();
  await tools.getByRole('button',{name:'Texte',exact:true}).click();
  await frame.evaluate(()=>document.querySelector('iframe')?.setAttribute('style','border:0'));
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  const box = await frame.locator('iframe').boundingBox();
  assert.ok(box);
  await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
  await tools.getByText('Sélectionne une zone plus précise.').waitFor();
  await frame.evaluate(()=>{
    const clone = document.querySelector('iframe')!.cloneNode() as HTMLIFrameElement;
    document.body.appendChild(clone);
  });
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  await page.locator('.st-review-panel header').getByRole('button',{name:/^Fermer/}).click();
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.querySelector('iframe')?.style.pointerEvents ?? 'x') === '') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')?.style.pointerEvents),'',
    'closing the tool restored the frame pointer-events');
  assert.equal(await frame.evaluate(()=>document.querySelectorAll('iframe')[1]?.style.pointerEvents),'',
    'closing the tool restored a frame cloned while it was active');
  const boxAfter = await frame.locator('iframe').first().boundingBox();
  assert.ok(boxAfter);
  await page.mouse.click(boxAfter.x+boxAfter.width/2,boxAfter.y+boxAfter.height/2);
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.querySelector('iframe')?.contentDocument?.body.dataset.clicked) === '1') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')?.contentDocument?.body.dataset.clicked),'1',
    'the frame receives clicks again after the tool closed');
});

test('a frame in an open shadow root is routed when the tool arms', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const html = '<p>Morning observations</p><div id="host"></div>' +
    '<script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML=' +
    '"<iframe title=\'Nested\' width=\'240\' height=\'95\' srcdoc=\'<p>Shadow nested</p><script>addEventListener(String.fromCharCode(99,108,105,99,107),()=>{document.body.dataset.clicked=String.fromCharCode(49)})<\\/script>\'></iframe>";</script>';
  await serveReader(page,'fragment',{html});
  const frame = await publishedFrame(page);
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  const tools = page.locator('.review-tools');
  await tools.locator('[aria-pressed=true]').waitFor();
  await tools.getByRole('button',{name:'Texte',exact:true}).click();
  const point = await frame.evaluate(()=>{
    const nested = document.getElementById('host')!.shadowRoot!.querySelector('iframe')!;
    const rect = nested.getBoundingClientRect();
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
  });
  const shell = await page.locator('iframe.published-page').boundingBox();
  assert.ok(shell);
  await page.mouse.click(shell.x+point.x,shell.y+point.y);
  await tools.getByText('Sélectionne une zone plus précise.').waitFor();
  await page.locator('.st-review-panel header').getByRole('button',{name:/^Fermer/}).click();
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.getElementById('host')!.shadowRoot!.querySelector('iframe')!.style.pointerEvents ?? 'x') === '') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.getElementById('host')!.shadowRoot!.querySelector('iframe')!.style.pointerEvents),'',
    'closing the tool restored the shadow frame pointer-events');
  const after = await frame.evaluate(()=>{
    const nested = document.getElementById('host')!.shadowRoot!.querySelector('iframe')!;
    const rect = nested.getBoundingClientRect();
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
  });
  const shellAfter = await page.locator('iframe.published-page').boundingBox();
  assert.ok(shellAfter);
  await page.mouse.click(shellAfter.x+after.x,shellAfter.y+after.y);
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.getElementById('host')!.shadowRoot!.querySelector('iframe')!.contentDocument?.body.dataset.clicked) === '1') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.getElementById('host')!.shadowRoot!.querySelector('iframe')!.contentDocument?.body.dataset.clicked),'1',
    'the shadow frame receives clicks again after the tool closed');
});

test('an invisible frame added later does not block a text tap behind it', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await serveReader(page,'fragment');
  const frame = await publishedFrame(page);
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  const tools = page.locator('.review-tools');
  await tools.locator('[aria-pressed=true]').waitFor();
  await tools.getByRole('button',{name:'Texte',exact:true}).click();
  await frame.evaluate(()=>{
    const hidden = document.createElement('iframe');
    hidden.title = 'Hidden';
    hidden.style.cssText = 'position:absolute;left:0;top:0;width:300px;height:200px;opacity:0';
    hidden.srcdoc = '<p>Hidden nested</p><script>addEventListener(\'click\',()=>{document.body.dataset.clicked=\'1\'})</script>';
    document.body.appendChild(hidden);
  });
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  const paragraph = await frame.locator('p').first().boundingBox();
  assert.ok(paragraph);
  await page.mouse.click(paragraph.x+30,paragraph.y+10);
  await page.locator('.review-draft').waitFor();
  assert.equal(await tools.getByText('Sélectionne une zone plus précise.').count(),0);
  await page.locator('.review-draft').getByRole('button',{name:'Fermer',exact:true}).click();
  await page.locator('.st-review-panel header').getByRole('button',{name:/^Fermer/}).click();
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.querySelector('iframe')?.style.pointerEvents ?? 'x') === '') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')?.style.pointerEvents),'',
    'closing the tool restored the added frame pointer-events');
  const shellAfter = await page.locator('iframe.published-page').boundingBox();
  assert.ok(shellAfter);
  await page.mouse.click(shellAfter.x+150,shellAfter.y+40);
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.querySelector('iframe')?.contentDocument?.body.dataset.clicked) === '1') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')?.contentDocument?.body.dataset.clicked),'1',
    'the added frame receives clicks again after the tool closed');
});

test('a whole-page draft stays in its field across a republication', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment',{failAgent:true});
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.clock.fastForward(3000);
  await page.clock.fastForward(3000);
  await page.getByRole('button',{name:/^Commentaires/}).click();
  const panel = page.locator('.st-review-panel');
  const entry = panel.getByRole('textbox',{name:'Page entière'});
  await entry.waitFor();
  await entry.fill('Unsent whole page');
  store.replace('<h1>Field notes</h1><p>Morning observations</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<30;i++) {
    if (await entry.inputValue().catch(()=>'') === 'Unsent whole page') break;
    await page.clock.fastForward(500);
  }
  assert.equal(await entry.inputValue(),'Unsent whole page');
  await panel.locator('textarea:focus').waitFor();
  assert.ok(await entry.evaluate(el=>el===document.activeElement),'the whole-page field kept the focus');
  await panel.getByRole('button',{name:'Publier',exact:true}).click();
  await panel.locator('.summary').filter({hasText:'Unsent whole page'}).waitFor();
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.deepEqual(decodeAnchor(anchor.surfaceKey),{t:'element',v:store.ctx.releaseId,sel:':scope'});
});

test('Annuler, Escape and a closed text draft keep their text reachable', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  const draft = page.locator('.review-draft');
  await draft.getByRole('textbox').fill('Block text kept');
  await draft.getByRole('button',{name:'Annuler',exact:true}).click();
  await draft.waitFor({state:'detached'});
  await frame.locator('p').first().click();
  assert.equal(await draft.getByRole('textbox').inputValue(),'Block text kept',
    'Annuler kept the block text for the same block');
  for (let i=0;i<12 && await draft.count();i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
  }
  assert.equal(await draft.count(),0,'Escape closed the dialog');
  await frame.locator('p').first().click();
  assert.equal(await draft.getByRole('textbox').inputValue(),'Block text kept',
    'Escape kept the block text for the same block');
  await draft.getByRole('button',{name:'Fermer',exact:true}).click();
  await draft.waitFor({state:'detached'});
  await page.locator('.review-tools').getByRole('button',{name:'Texte',exact:true}).click();
  await frame.locator('p').first().click();
  await draft.getByRole('textbox').fill('Text draft kept');
  await draft.getByRole('button',{name:'Fermer',exact:true}).click();
  await draft.waitFor({state:'detached'});
  const orphans = page.locator('.review-orphan');
  await orphans.filter({hasText:'Text draft kept'}).waitFor();
  assert.equal(await orphans.count(),2,'the closed block text is offered too');
  await orphans.filter({hasText:'Text draft kept'}).getByRole('button',{name:'Déplacer sur la page entière'}).click();
  const entry = page.locator('.st-review-panel').getByRole('textbox',{name:'Page entière'});
  assert.equal(await entry.inputValue(),'Text draft kept');
  assert.equal(store.writes.length,0);
});

test('a block comment recorded with a lost answer moved to the whole page exists once', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{loseComment:false});
    window.fetch = async (input,init) => {
      const url = String(input);
      if (state.loseComment && init?.method === 'POST' && !url.includes('/annotations') && !url.includes('/threads')) {
        state.loseComment = false;
        await send(input,init);
        throw new TypeError('connection lost');
      }
      return send(input,init);
    };
  });
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  const draft = page.locator('.review-draft');
  await draft.getByRole('textbox').fill('Moved whole note');
  await page.evaluate(()=>Object.assign(window,{loseComment:true}));
  await draft.getByRole('button',{name:'Publier',exact:true}).click();
  for (let i=0;i<40 && store.writes.length < 3;i++) await page.waitForTimeout(25);
  assert.equal(store.writes.length,3,'the block comment was recorded before its answer was lost');
  await draft.getByRole('button',{name:'Fermer',exact:true}).click();
  await draft.waitFor({state:'detached'});
  const orphan = page.locator('.review-orphan').filter({hasText:'Moved whole note'});
  await orphan.waitFor();
  await orphan.getByRole('button',{name:'Déplacer sur la page entière'}).click();
  const entry = page.locator('.st-review-panel').getByRole('textbox',{name:'Page entière'});
  assert.equal(await entry.inputValue(),'Moved whole note');
  await page.locator('.st-review-panel').getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Moved whole note'}).waitFor();
  for (let i=0;i<40 && store.writes.length === 3;i++) await page.waitForTimeout(25);
  assert.equal(store.writes.length,3,'publishing the moved text posted nothing again');
  assert.equal(store.comments.length,1,'the text exists once on the server');
  assert.equal(await page.locator('.st-review-panel').getByText('Moved whole note',{exact:true}).count(),1,
    'the text is visible once in the panel');
});

test('a block draft on a page of 100 blocks reopens after a republication', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const html = Array.from({length:100},(_,i)=>'<p>Block ' + i + ' text</p>').join('');
  const store = await serveReader(page,'fragment',{html});
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').getByText('Block 99 text',{exact:true}).click();
  const box = page.locator('.review-draft textarea');
  await box.fill('Last block draft');
  store.replace(html);
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<30;i++) {
    if (await box.inputValue().catch(()=>'') === 'Last block draft') break;
    await page.clock.fastForward(500);
  }
  assert.equal(await box.inputValue(),'Last block draft');
  await page.locator('.review-marks rect').waitFor();
  assert.equal(await page.locator('.review-orphan').count(),0,
    'a block still on screen is not declared gone');
  await page.locator('.review-draft').getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Last block draft'}).waitFor();
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.equal(decodeAnchor(anchor.surfaceKey)?.v, store.ctx.releaseId);
});

test('a block draft with blocks added above keeps its fallback key on the same block', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment',{html:
    '<h1>Field notes</h1><p>Morning observations</p><p>Later notes</p>'});
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').getByText('Morning observations',{exact:true}).click();
  const box = page.locator('.review-draft textarea');
  await box.click();
  await box.fill('Draft below the insertion');
  store.replace('<h1>Field notes</h1><p>Inserted above</p><p>Morning observations</p><p>Later notes</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<30;i++) {
    if (await box.inputValue().catch(()=>'') === 'Draft below the insertion') break;
    await page.clock.fastForward(500);
  }
  assert.equal(await box.inputValue(),'Draft below the insertion');
  await page.locator('.review-marks rect').waitFor();
  await page.locator('.review-draft').getByRole('button',{name:'Publier',exact:true}).click();
  await page.locator('.summary').filter({hasText:'Draft below the insertion'}).waitFor();
  assert.equal(store.writes.length,3);
  const {anchor} = store.annotations[0].visualAnchors[0];
  assert.equal(anchor.kind,'ui');
  assert.deepEqual(decodeAnchor(anchor.surfaceKey),
    {t:'element',v:store.ctx.releaseId,sel:'p:nth-of-type(2)'},
    'the fallback key names the same block in the new version, not the inserted one');
});

test('a dialog closed after its block moved keeps its text reachable', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment',{html:
    '<h1>Field notes</h1><p>Morning observations</p><p>Later notes</p>'});
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').getByText('Morning observations',{exact:true}).click();
  const box = page.locator('.review-draft textarea');
  await box.fill('Moved block draft');
  store.replace('<h1>Field notes</h1><p>Inserted above</p><p>Morning observations</p><p>Later notes</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<30;i++) {
    if (await box.inputValue().catch(()=>'') === 'Moved block draft') break;
    await page.clock.fastForward(500);
  }
  assert.equal(await box.inputValue(),'Moved block draft',
    'the reopened dialog kept its text on the moved block');
  await page.locator('.review-draft').getByRole('button',{name:'Fermer',exact:true}).click();
  await page.locator('.review-draft').waitFor({state:'detached'});
  const orphan = page.locator('.review-orphan').filter({hasText:'Moved block draft'});
  await orphan.waitFor();
  assert.match(await orphan.textContent() ?? '',/Ton brouillon est conservé/);
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').getByText('Morning observations',{exact:true}).click();
  assert.equal(await box.inputValue(),'Moved block draft',
    'tapping the moved block brings its text back instead of an empty dialog');
  assert.equal(store.writes.length,0);
});

test('two drawings closed with text are both offered in the panel', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  const tools = page.locator('.review-tools');
  await tools.locator('[aria-pressed=true]').waitFor();
  const draft = page.locator('.review-draft');
  const draw = async (near: string) => {
    const box = await page.frameLocator('.published-page').getByText(near,{exact:true}).boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x+1,box.y+1);
    await page.frameLocator('.published-page').locator('html > canvas').waitFor();
    await page.mouse.down();
    await page.mouse.move(box.x+box.width-1,box.y+box.height-1,{steps:3});
    await page.mouse.up();
    await draft.waitFor();
  };
  const closeWithText = async (text: string) => {
    await draft.getByRole('textbox').fill(text);
    await draft.getByRole('button',{name:'Fermer',exact:true}).click();
    await draft.waitFor({state:'detached'});
  };
  await tools.getByRole('button',{name:'Rectangle',exact:true}).click();
  await draw('Morning observations');
  await closeWithText('First drawing text');
  await tools.locator('[aria-pressed=true]').waitFor();
  await tools.getByRole('button',{name:'Rectangle',exact:true}).click();
  await draw('Field notes');
  await closeWithText('Second drawing text');
  const orphans = page.locator('.review-orphan');
  await orphans.nth(1).waitFor();
  assert.equal(await orphans.count(),2,'both closed drawings are offered at once');
  assert.match(await orphans.nth(0).textContent() ?? '',/First drawing text/);
  assert.match(await orphans.nth(1).textContent() ?? '',/Second drawing text/);
  await orphans.nth(0).getByRole('button',{name:'Déplacer sur la page entière'}).click();
  const entry = page.locator('.st-review-panel').getByRole('textbox',{name:'Page entière'});
  assert.equal(await entry.inputValue(),'First drawing text');
  assert.equal(await orphans.count(),1,'moving the first offer leaves the second one offered');
  assert.match(await orphans.nth(0).textContent() ?? '',/Second drawing text/);
  assert.equal(store.writes.length,0);
});

test('« Modifier la sélection » keeps neighbouring blocks on a page of 100 blocks', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  // The top padding keeps the rectangle below off Block 51's text, so it
  // touches only the block's box and Block 51 is a neighbour, not a hit.
  const html = Array.from({length:100},(_,i)=>'<p style="padding-top:8px">Block ' + i + ' text</p>').join('');
  const store = await serveReader(page,'fragment',{html});
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  const tools = page.locator('.review-tools');
  await tools.locator('[aria-pressed=true]').waitFor();
  await tools.getByRole('button',{name:'Rectangle',exact:true}).click();
  const frame = page.frameLocator('.published-page');
  await frame.locator('html > canvas').waitFor();
  const fifty = frame.getByText('Block 50 text',{exact:true});
  const fiftyOne = frame.getByText('Block 51 text',{exact:true});
  await fifty.scrollIntoViewIfNeeded();
  await fiftyOne.scrollIntoViewIfNeeded();
  const top = await fifty.boundingBox();
  const bottom = await fiftyOne.boundingBox();
  assert.ok(top && bottom);
  await page.mouse.move(top.x+1,top.y+1);
  await page.mouse.down();
  await page.mouse.move(bottom.x+bottom.width-1,bottom.y+2,{steps:3});
  await page.mouse.up();
  const draft = page.locator('.review-draft');
  await draft.waitFor();
  // Give a wrongly asked-for anchor time to switch the list to known blocks.
  await page.waitForTimeout(1500);
  await draft.getByText('Modifier la sélection',{exact:true}).click();
  const neighbour = draft.locator('label').filter({hasText:'Block 51 text'});
  await neighbour.waitFor();
  assert.equal(await neighbour.count(),1,'the neighbouring block stays available to add to the drawing');
  assert.equal(store.writes.length,0);
});

test('another signed-in person drops every kept text', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  await postBlockNote(page,'First note');
  await page.locator('.summary').filter({hasText:'First note'}).click();
  const reply = page.locator('.reply textarea');
  await reply.click();
  await reply.fill('Private reply draft');
  store.ctx.principal = 'other';
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<30 && await page.locator('.st-review-panel').count();i++) {
    await page.clock.fastForward(500);
  }
  assert.equal(await page.locator('.st-review-panel').count(),0,
    'the panel closed without keeping the other signer state');
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.summary').filter({hasText:'First note'}).click();
  assert.equal(await page.locator('.reply textarea').inputValue(),'',
    'the other signer does not see the kept text');
  store.ctx.principal = 'reader';
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-3"]').waitFor();
  for (let i=0;i<30 && await page.locator('.st-review-panel').count();i++) {
    await page.clock.fastForward(500);
  }
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.summary').filter({hasText:'First note'}).click();
  assert.equal(await page.locator('.reply textarea').inputValue(),'',
    'switching back does not restore the dropped text');
  assert.equal(store.writes.length,3);
});

test('when only the comments are refused for the new version, the old threads are cleared', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  await page.addInitScript(()=>{
    if (window !== top) return;
    const send = window.fetch, state = Object.assign(window,{refuseContext:false});
    window.fetch = (input,init) => state.refuseContext && String(input).includes('/context')
      ? Promise.resolve(Response.json({code:'denied'},{status:403}))
      : send(input,init);
  });
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').locator('p').first().click();
  await postBlockNote(page,'First kept');
  await page.locator('.summary').filter({hasText:'First kept'}).click();
  await page.getByText('First kept',{exact:true}).waitFor();
  await page.evaluate(()=>Object.assign(window,{refuseContext:true}));
  store.replace('<h1>Field notes</h1><p>Morning observations</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  await page.getByText('Les commentaires n’ont pas pu être chargés.').waitFor();
  assert.equal(await page.locator('.st-review-panel').count(),0,
    'the previous threads do not stay readable under the refusal');
  assert.equal(await page.getByText('First kept',{exact:true}).count(),0);
  assert.equal(store.writes.length,3);
});

test('a republication does not steal the focus from a field outside the panel', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await page.clock.install();
  const store = await serveReader(page,'fragment');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  const outside = await page.evaluateHandle(()=>{
    const el = document.createElement('input');
    el.id = 'outside-field';
    document.body.appendChild(el);
    el.focus();
    return el;
  });
  assert.ok(await outside.evaluate(el=>el===document.activeElement));
  store.replace('<h1>Field notes</h1><p>Morning observations</p>');
  await page.clock.fastForward(40_000);
  await page.locator('main[data-reader-state="reading-2"]').waitFor();
  for (let i=0;i<20;i++) await page.clock.fastForward(500);
  assert.ok(await outside.evaluate(el=>el===document.activeElement),
    'the reopened panel did not take the focus');
});

test('a frame the page moves keeps its own pointer-events after the tool closes', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  const html = '<p>Morning observations</p>' +
    '<iframe title="Forecast" width="270" height="126" srcdoc="<p>Nested forecast</p><script>addEventListener(\'click\',()=>document.body.setAttribute(\'data-clicked\',\'1\'))</script>"></iframe>';
  await serveReader(page,'fragment',{html});
  const frame = await publishedFrame(page);
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.evaluate(()=>{
    const nested = document.querySelector('iframe')!;
    nested.remove();
    document.body.appendChild(nested);
  });
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  await frame.evaluate(()=>document.querySelector('iframe')!.style.setProperty('pointer-events','all','important'));
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')!.style.pointerEvents),'none',
    'taps stay routed after the page moved the frame');
  // Past the correction cap the page's later choices stop being corrected
  // but must still be the ones restored when the tool closes.
  for (let i=0;i<22;i++) {
    await frame.evaluate(()=>document.querySelector('iframe')!.style.setProperty('pointer-events','all','important'));
    await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,20)));
  }
  await frame.evaluate(()=>document.querySelector('iframe')!.style.setProperty('pointer-events','all'));
  await frame.evaluate(()=>new Promise((resolve)=>setTimeout(resolve,50)));
  await page.locator('.st-review-panel header').getByRole('button',{name:/^Fermer/}).click();
  for (let i=0;i<16;i++) await page.waitForTimeout(25);
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')!.style.pointerEvents),'all',
    'closing restored the value the page last chose, not our correction');
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')!.style.getPropertyPriority('pointer-events')),'',
    'closing restored the last priority the page chose past the correction cap, not the capped snapshot');
  const box = await frame.locator('iframe').boundingBox();
  assert.ok(box);
  await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
  for (let i=0;i<40;i++) {
    if (await frame.evaluate(()=>document.querySelector('iframe')?.contentDocument?.body.dataset.clicked) === '1') break;
    await page.waitForTimeout(25);
  }
  assert.equal(await frame.evaluate(()=>document.querySelector('iframe')?.contentDocument?.body.dataset.clicked),'1',
    'the moved frame receives clicks again after the tool closed');
});

// Hold every view answer of the published frame until released. The frame
// bundles the current MessagePort.prototype.postMessage when it loads, and
// this init script runs before it, so the hold sits on that captured path.
// A session flag lets a test keep the hold across a reload of the frame.
async function holdFrameViews(page: import('playwright-core').Page) {
  await page.addInitScript(()=>{
    if (window === top || location.pathname !== '/index.html') return;
    let heldOnReload = false;
    try { heldOnReload = sessionStorage.getItem('__pinHoldOn') === '1'; } catch { /* start unheld */ }
    const state = {active:heldOnReload, views:0, queue:[] as [MessagePort,string][],
      post: MessagePort.prototype.postMessage};
    Object.assign(window,{__pinHold:state, __releasePins:()=>{
      state.active = false;
      for (const [port,data] of state.queue.splice(0)) Reflect.apply(state.post,port,[data]);
    }});
    MessagePort.prototype.postMessage = function(this: MessagePort, data: unknown, ...rest: unknown[]) {
      if (state.active && typeof data === 'string' && data.startsWith('{"type":"view"')) {
        state.views++;
        state.queue.push([this,data]);
        return;
      }
      return Reflect.apply(state.post,this,[data,...rest]);
    };
  });
}

async function heldViewCount(page: import('playwright-core').Page) {
  const published = page.frame({url: raw + '/index.html'})!;
  return published.evaluate(()=>
    (window as unknown as {__pinHold:{views:number}}).__pinHold.views);
}

test('pins already on screen stay while the answer after a send is held, and a retained pin still opens its thread', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await holdFrameViews(page);
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  await postBlockNote(page,'First held');
  const pins = page.locator('button.st-review-pin');
  const firstPin = page.locator('button.st-review-pin[data-pin-index="1"]');
  await pins.nth(0).waitFor();
  await page.locator('.reader-review[data-anchor-survey="settled"]').waitFor();
  assert.equal(await pins.count(),1);
  const published = page.frame({url: raw + '/index.html'})!;
  await published.evaluate(()=>{
    (window as unknown as {__pinHold:{active:boolean}}).__pinHold.active = true;
  });
  await frame.getByText('Field notes').click();
  await postBlockNote(page,'Second held');
  for (let i=0;i<60;i++) {
    if (await heldViewCount(page) > 0) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await heldViewCount(page) > 0,'the frame answer after the send is held');
  for (let i=0;i<24;i++) {
    assert.equal(await firstPin.count(),1,
      'the first pin must not drop while its replacement is held');
    await page.waitForTimeout(25);
  }
  await firstPin.evaluate((el: HTMLElement)=>el.click());
  await page.locator('.reply textarea').waitFor();
  await published.evaluate(()=>{
    (window as unknown as {__releasePins?:()=>void}).__releasePins?.();
  });
  await pins.nth(1).waitFor();
  await page.locator('.reader-review[data-anchor-survey="settled"]').waitFor();
  assert.equal(await pins.count(),2);
  assert.equal(store.writes.length,6);
});

test('a frame navigation drops retained pins instead of keeping them for the old document', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await holdFrameViews(page);
  const store = await serveReader(page,'fragment');
  const frame = page.frameLocator('.published-page');
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').first().click();
  await postBlockNote(page,'First kept');
  const pins = page.locator('button.st-review-pin');
  const firstPin = page.locator('button.st-review-pin[data-pin-index="1"]');
  await pins.nth(0).waitFor();
  await page.locator('.reader-review[data-anchor-survey="settled"]').waitFor();
  assert.equal(await pins.count(),1);
  const published = page.frame({url: raw + '/index.html'})!;
  await published.evaluate(()=>{
    (window as unknown as {__pinHold:{active:boolean}}).__pinHold.active = true;
    sessionStorage.setItem('__pinHoldOn','1');
  });
  await frame.getByText('Field notes').click();
  await postBlockNote(page,'Second kept');
  for (let i=0;i<60;i++) {
    if (await heldViewCount(page) > 0) break;
    await page.waitForTimeout(25);
  }
  assert.ok(await heldViewCount(page) > 0,'the frame answer after the send is held');
  assert.equal(await firstPin.count(),1,
    'the first pin is retained before the navigation');
  await published.evaluate(()=>location.reload());
  let dropped = false;
  for (let i=0;i<240;i++) {
    if (await firstPin.count().catch(()=>0) === 0) { dropped = true; break; }
    await page.waitForTimeout(25);
  }
  assert.ok(dropped,'navigation removed the retained pins');
  for (let i=0;i<40;i++) {
    const released = await published.evaluate(()=>{
      (window as unknown as {__releasePins?:()=>void}).__releasePins?.();
      return true;
    }).then(()=>true).catch(()=>false);
    if (released) break;
    await page.waitForTimeout(25);
  }
  let rebuilt = false;
  for (let i=0;i<400;i++) {
    if (await pins.count().catch(()=>0) === 2) { rebuilt = true; break; }
    await page.waitForTimeout(25);
  }
  assert.ok(rebuilt,'pins are rebuilt on the new document');
  assert.equal(store.writes.length,6);
});

test('a pin follows its block when the page moves it without a scroll', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(1800);
  await serveReader(page,'fragment',{html:
    '<h1>Field notes</h1><p>Morning observations</p><p>Later notes</p>'});
  await page.getByRole('button',{name:/^Commentaires, 0/}).waitFor();
  await page.getByRole('button',{name:/^Commentaires/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await page.frameLocator('.published-page').getByText('Later notes',{exact:true}).click();
  await postBlockNote(page,'Moving pin note');
  const pin = page.locator('button.st-review-pin[data-pin-index="1"]');
  await pin.waitFor();
  await page.locator('.reader-review[data-anchor-survey="settled"]').waitFor();
  const published = page.frame({url:raw+'/index.html'})!;
  // A style change moves the block without any scroll or resize. The
  // 150 ms survey debounce cannot answer that fast, so only the immediate
  // held refresh can move the pin in time. Compare the instant the block
  // moved, noted in the frame, with the instant the pin was seen moved in
  // the reader, instead of a window started before the round trips that
  // set this up; the same refresh drops a block that disappears instead
  // of moving.
  const polling = page.evaluate(() => new Promise<number|null>((resolve) => {
    const el = document.querySelector('button.st-review-pin[data-pin-index="1"]')!;
    const start = performance.now();
    const top0 = el.getBoundingClientRect().top;
    (window as unknown as {__pinPolling?: boolean}).__pinPolling = true;
    const check = () => {
      if (el.getBoundingClientRect().top > top0 + 100) return resolve(Date.now());
      if (performance.now() - start > 1500) return resolve(null);
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }));
  for (let i=0;i<40;i++) {
    if (await page.evaluate(() => (window as unknown as {__pinPolling?: boolean}).__pinPolling).catch(()=>false)) break;
    await page.waitForTimeout(5);
  }
  const movedAt = await published.evaluate(() => {
    document.querySelectorAll('p')[1]!.style.transform = 'translateY(120px)';
    return Date.now();
  });
  const pinMovedAt = await polling;
  assert.ok(pinMovedAt !== null && pinMovedAt >= movedAt && pinMovedAt - movedAt < 150,
    'the pin followed the moved block before the next survey');
  await page.waitForTimeout(500);
  assert.equal(await pin.count(),1,'the pin is still there after the survey settles');
});
