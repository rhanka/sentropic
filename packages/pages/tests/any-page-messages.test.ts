import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { serveReader, raw, site } from './fixtures/any-page/reader.ts';
import { gestures } from './fixtures/any-page/gestures.ts';

test('page scripts cannot receive the selection port or pick a target by dispatching events', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage();
  await page.addInitScript(site => {
    if (location.origin === site) localStorage.setItem('reader-test','site only');
  },site);
  const state = await serveReader(page,'intercept');
  await page.getByRole('button',{name:/^Commentaires, 0/}).click();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  const published = page.frame({url:raw+'/index.html'})!;
  assert.equal(await page.evaluate(()=>localStorage.getItem('reader-test')),'site only');
  const observed = await published.evaluate(async site => {
    const p = document.querySelector('p')!;
    parent.postMessage({protocol:'stp.review/1',kind:'ready',nonce:'AAAAAAAAAAAAAAAAAAAAAA'},site);
    parent.postMessage({type:'pick',serial:1},site);
    parent.postMessage({type:'submit',body:'forged'},site);
    p.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));
    p.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    return {port:document.body.dataset.receivedPort,session:localStorage.getItem('reader-test')};
  },site);
  assert.equal(observed.port,undefined);
  assert.equal(observed.session,null);
  assert.equal(await page.locator('.review-draft').count(),0);
  assert.deepEqual(state.writes,[]);
  await page.frameLocator('iframe.published-page').getByText('Morning observations').click();
  await page.locator('.review-draft textarea').waitFor();
  assert.deepEqual(state.writes,[]);
});

test('early reader scripts leave author style, connection and worker policies in force', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  // A control without a meta policy proves the local endpoints work under the HTTP sandbox.
  for (const name of ['fragment','strict','focus']) {
    const page = await browser.newPage();
    await serveReader(page,name);
    await page.route(raw+'/probe',route=>route.fulfill({contentType:'text/javascript',body:'postMessage("ok")'}));
    await page.getByRole('button',{name:/^Commentaires, 0/}).click();
    await page.locator('.review-tools [aria-pressed=true]').waitFor();
    const result = await page.frame({url:raw+'/index.html'})!.evaluate(async () => {
      const violations = new Set<string>();
      document.addEventListener('securitypolicyviolation',e=>violations.add(e.effectiveDirective));
      const element = document.createElement('div');
      element.id = 'probe';
      document.body.append(element);
      const sheet = document.createElement('style');
      sheet.textContent = '#probe { margin-top:19px }';
      document.head.append(sheet);
      element.setAttribute('style','margin-right:11px');
      const style = getComputedStyle(element);
      const rule = style.marginTop, attribute = style.marginRight;
      element.style.paddingLeft = '21px';
      const connected = await fetch('/probe').then(r=>r.ok,()=>false);
      const worker = await new Promise<boolean>(resolve=>{
        try {
          const w = new Worker('/probe');
          w.onmessage = () => { w.terminate(); resolve(true); };
          w.onerror = () => { w.terminate(); resolve(false); };
        } catch { resolve(false); }
      });
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      return {rule,attribute,cssom:style.paddingLeft,connected,worker,violations:[...violations].sort()};
    });
    const control = name === 'fragment', strict = name === 'strict';
    const directives = control ? [] : ['connect-src','worker-src'];
    if (strict) directives.push('style-src-elem','style-src-attr');
    assert.deepEqual(result,{
      rule:strict ? '0px' : '19px', attribute:strict ? '0px' : '11px', cssom:'21px',
      connected:control, worker:control, violations:directives.sort(),
    }, name);
    await page.close();
  }
});

test('a late parent replacement leaves the original frame binding intact', async t => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(1800);
  const html = `<p>Morning observations</p><script>
    addEventListener('load',()=>addEventListener('message',event=>{
      if (event.data?.kind === 'bind') window.parent = null;
      if (event.data === 'pages.selection.v1') document.body.dataset.forwarded = 'yes';
    }));
  </script>`;
  const state = await serveReader(page,'fragment',{html});
  await page.getByRole('button',{name:/^Commentaires, 0/}).click();
  const frame = page.frameLocator('iframe.published-page');
  await frame.locator('p').waitFor();
  await Promise.race([page.locator('.review-marks').waitFor(),frame.locator('body[data-forwarded]').waitFor()]);
  assert.equal(await frame.locator('body').evaluate(()=>window.parent===null),true);
  assert.equal(await frame.locator('body').getAttribute('data-forwarded'),null);
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  await frame.locator('p').click();
  await page.locator('.review-draft textarea').waitFor();
  assert.deepEqual(state.writes,[]);
});

test('input and preview use the original clock, events, timers and abort controller', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  for (const kind of ['rect','block'] as const) {
    const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
    page.setDefaultTimeout(1800);
    const state = await serveReader(page,'fragment');
    await page.locator('.review-marks').waitFor();
    const frame = page.frame({url:raw+'/index.html'})!;
    await frame.locator('p').evaluate(()=>{
      const calls: string[] = [];
      Object.assign(window,{calls});
      for (const [object,keys] of [
        [performance,['now']], [window,['AbortController','setTimeout','clearTimeout']],
        [Event.prototype,['preventDefault','stopImmediatePropagation','composedPath']],
        [EventTarget.prototype,['addEventListener','removeEventListener']],
        [AbortController.prototype,['abort']],
      ] as const) for (const key of keys) {
        const original = Reflect.get(object,key);
        Reflect.set(object,key,new Proxy(original,{
          apply(fn,self,args){ calls.push(key); return Reflect.apply(fn,self,args); },
          construct(fn,args){ calls.push(key); return Reflect.construct(fn,args); },
        }));
      }
    });
    await gestures(page,'fragment',kind,true).select();
    assert.equal(state.writes.length,3);
    assert.deepEqual(await frame.evaluate(()=>[...new Set(Reflect.get(window,'calls'))]),[],kind);
    await page.close();
  }
});

test('block labels use the original HTMLElement and keep names on blank content', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(1800);
  await serveReader(page,'labels',{html:'<p>Morning<br>observations</p><p aria-label="Forecast"><br> </p>'});
  await page.locator('.review-marks').waitFor();
  const paragraphs = page.frameLocator('.published-page').locator('p');
  await paragraphs.first().evaluate(()=>Reflect.set(window,'HTMLElement',class {}));
  await gestures(page,'labels','block',false).open();
  await page.locator('.review-tools [aria-pressed=true]').waitFor();
  const labels = [];
  for (const p of [paragraphs.first(),paragraphs.last()]) {
    await p.hover();
    await page.locator('.review-marks rect').waitFor();
    labels.push(await page.locator('.review-announcement').textContent());
  }
  assert.deepEqual(labels,['Paragraphe · Morning observations','Paragraphe · Forecast']);
});

test('selection messages ignore page JSON, inherited serializers and array mapping', async t=>{
  const browser = await chromium.launch(await browserOptions(t));
  t.after(()=>browser.close());
  const results = [];
  for (const kind of ['block','text','rect','lasso'] as const) {
    const page = await browser.newPage({viewport:{width:1440,height:844}});
    page.setDefaultTimeout(1800);
    const store = await serveReader(page,'fragment');
    await page.locator('.review-marks').waitFor();
    const paragraph = page.frameLocator('.published-page').locator('p').first();
    await paragraph.evaluate(()=>{
      const calls = new Set<string>();
      Object.assign(window,{calls});
      for (const key of [Symbol.iterator,'every','some','push'] as const) {
        Reflect.set(Array.prototype,key,new Proxy(Reflect.get(Array.prototype,key),{
          apply(fn,self,args) {
            const a = self as unknown[];
            if (key===Symbol.iterator && (a[0]==='type' || (a.length===2 && a[0]===0 && a[1]===1)))
              calls.add('iterator');
            if (key==='every' && (a[0] as {path?:string})?.path) calls.add(key);
            if (key==='some' && (a[0] instanceof MutationRecord ||
                (a.length===4 && typeof a[0]==='number'))) calls.add(key);
            if (key==='push' && args[0] instanceof HTMLParagraphElement) calls.add(key);
            return Reflect.apply(fn,self,args);
          },
        }));
      }
      for (const proto of [Object.prototype,Array.prototype]) {
        Object.defineProperty(proto,'toJSON',{value() {
          calls.add(Array.isArray(this)?'array.toJSON':'object.toJSON');
          return this;
        }});
      }
      for (const [object,key] of [[JSON,'parse'],[JSON,'stringify'],[Array.prototype,'map'],
        [TextEncoder.prototype,'encode']] as const) {
        Reflect.set(object,key,new Proxy(Reflect.get(object,key),{
          apply(fn,self,args){ calls.add(key); return Reflect.apply(fn,self,args); },
        }));
      }
    });
    const {open,select,verify} = gestures(page,'fragment',kind,false);
    if (kind==='rect' || kind==='lasso') await select();
    else {
      await open();
      await page.locator('.review-tools [aria-pressed=true]').waitFor();
      if (kind==='text') await page.getByRole('button',{name:'Texte',exact:true}).click();
      await paragraph.hover();
      await page.locator('.review-marks rect').waitFor();
      assert.equal(await page.locator('.review-draft').count(),0);
      await paragraph.click({position:{x:14,y:8}});
      const draft = page.locator('.review-draft');
      await draft.getByRole('textbox').fill('fragment '+kind);
      await draft.getByRole('button',{name:'Publier'}).click();
    }
    await page.locator('[data-anchor-survey=settled]').waitFor();
    await paragraph.evaluate(p=>p.setAttribute('title','Updated'));
    await page.locator('[data-anchor-survey=pending]').waitFor();
    await page.locator('[data-anchor-survey=settled]').waitFor();
    results.push([kind,await paragraph.evaluate(()=>Array.from(Reflect.get(window,'calls')))]);
    await verify();
    assert.equal(store.writes.length,3);
    await page.close();
  }
  assert.deepEqual(results,[['block',[]],['text',[]],['rect',[]],['lasso',[]]]);
});
