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
