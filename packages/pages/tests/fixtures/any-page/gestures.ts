import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import type { Tool } from '../../../shell/svelte/src/selection/port.ts';

type Area = { x: number; y: number; width: number; height: number };
export const modes = { block:'Bloc', text:'Texte', lasso:'Cercler', rect:'Rectangle' } as const;

// The shell's load precedes activation of the published document. Budget
// navigation separately from input, including on reload. No idle work is
// needed for this signal or for the first pick.
async function waitForPublishedPageLoad(page: Page, restoring: boolean) {
  const isPublication = (url: URL) => url.pathname === '/index.html';
  const published = page.frame({url:isPublication}) ?? await page.waitForEvent('framenavigated',
    frame => isPublication(new URL(frame.url())));
  await published.waitForLoadState('load', {timeout:15_000});
  // The frame can fire load before its first layout. The overlay mounts on
  // the selection port's ready message, even with idle callbacks held.
  // Only reload has stored geometry to restore before timing a reveal.
  const ready = restoring ? '.reader-review[data-anchor-survey=settled]' : '.review-marks';
  await page.locator(ready).waitFor({timeout:15_000});
}

async function stroke(page: Page, points: number[][], touch: boolean) {
  const [start,...rest] = points;
  if (touch) {
    const client = await page.context().newCDPSession(page);
    const move = (type:'touchStart'|'touchMove', [x,y]:number[]) =>
      client.send('Input.dispatchTouchEvent',{type,touchPoints:[{x,y}]});
    await move('touchStart',start);
    for (const point of rest) await move('touchMove',point);
    await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await client.detach();
  } else {
    await page.mouse.move(start[0],start[1]);
    await page.mouse.down();
    for (const [x,y] of rest) await page.mouse.move(x,y,{steps:3});
    await page.mouse.up();
  }
}

export function gestures(page:Page, name:string, kind:Tool, touch:boolean) {
  const frame = page.frameLocator('iframe.published-page');
  const press = (button:Locator) => touch ? button.tap() : button.click();
  const drawing = kind === 'lasso' || kind === 'rect';
  const dense = name.startsWith('dense-');
  const media = kind !== 'text' && (name === 'graphics' || name === 'frames');
  const target = media ? frame.locator(name === 'frames' ? 'iframe' : kind === 'lasso' ? 'svg' : 'canvas').first()
    : dense ? frame.locator('[data-target]')
    : name === 'long' ? frame.getByText('Observation number 2180',{exact:true}) : frame.locator('p').first();
  const bounds = async () => {
    const box = await target.boundingBox();
    assert.ok(box);
    return box;
  };
  const position = async (adjust=false) => {
    if (media || kind === 'block') return bounds();
    // Use the glyphs, including on RTL lines, rather than the centre of a wide paragraph.
    const word = await target.evaluate((element,{last,adjust})=>{
      const range = document.createRange();
      const text = element.firstChild as Text;
      const start = last ? text.length-'Morning reading.'.length : 0;
      range.setStart(text,start);
      range.setEnd(text,start+text.substringData(start,128).split(' ')[0].length);
      const r = range.getBoundingClientRect(), b = element.getBoundingClientRect();
      // A vertically centred cell can be taller than the phone frame.
      // Only scroll for input. Verification must rely on the reader's reveal.
      if (adjust && (r.top<0 || r.bottom>innerHeight)) scrollBy(0,(r.top+r.bottom-innerHeight)/2);
      return {x:r.x-b.x,y:r.y-b.y,width:r.width,height:r.height};
    },{last:name.startsWith('dense-single'),adjust});
    const box = await bounds();
    return {...word,x:word.x+box.x,y:word.y+box.y};
  };
  const open = async (restoring=false) => {
    if (dense) await waitForPublishedPageLoad(page,restoring);
    await press(page.getByRole('button',{name:/^Commentaires, \d+/}));
  };
  const select = async (prepare?: () => Promise<void>) => {
    await open();
    const tools = page.locator('.review-tools');
    await tools.locator('[aria-pressed=true]').waitFor();
    await prepare?.();
    if (kind !== 'block') await press(tools.getByRole('button',{name:modes[kind],exact:true}));
    if (drawing) await frame.locator('html > canvas').waitFor({state:'attached'});
    if (name === 'long' || dense) {
      const align = !dense || kind==='block' ? 'center' : name.startsWith('dense-single') ? 'end' : 'start';
      await target.evaluate((n,block:ScrollLogicalPosition)=>n.scrollIntoView({block}),align);
    }
    const {x,y,width,height} = await position(dense);
    if (drawing) {
      const x1 = x+1, y1 = y+1, x2 = x+width-1, y2 = y+height-1;
      await stroke(page,kind === 'rect' ? [[x1,y1],[x2,y2]] :
        [[x1,y1],[x2,y1],[x2,y2],[x1,y2],[x1,y1]],touch);
    } else {
      const left = x+Math.min(60,width/2), top = y+height/2;
      if (touch) await page.touchscreen.tap(left,top);
      else {
        if (kind === 'text') {
          // Wait for the newly armed text tool to answer with a visible hover before clicking.
          let error: unknown, armed = false;
          const ready = page.locator('.review-marks rect').waitFor()
            .then(() => { armed = true; }, (e: unknown) => { error = e; armed = true; });
          for (let step = 0; !armed; step++) {
            await page.mouse.move(left + (step & 1), top);
            if (!armed) await Promise.race([ready, page.evaluate(() => new Promise<number>(r => requestAnimationFrame(r)))]);
          }
          if (error) throw error;
        }
        await page.mouse.click(left,top);
      }
    }
    const draft = page.locator('.review-draft');
    if (touch && kind === 'block') await press(draft.getByRole('button',{name:'Commenter',exact:true}));
    const input = draft.getByRole('textbox');
    await input.pressSequentially(name + ' ' + kind,{delay:touch ? 40 : 0});
    await press(draft.getByRole('button',{name:'Publier',exact:true}));
    await draft.waitFor({state:'hidden'});
  };
  const verify = async () => {
    await page.reload();
    if (name === 'long' || dense) {
      await open(true);
      await press(page.locator('.st-review-panel .summary'));
      await page.locator('button.st-review-pin').waitFor();
    } else await press(page.locator('button.st-review-pin'));
    await page.getByText(name + ' ' + kind,{exact:true}).first().waitFor();
    const mark = page.locator('.review-marks ' + (kind === 'block' ? 'rect' : 'polygon.selected'));
    await mark.waitFor();
    const near = (actual:Area, expected:Area) =>
      (['x','y','width','height'] as const).every(k=>Math.abs(actual[k]-expected[k]) < 4);
    // Opening the panel resizes the frame. Wait for the updated geometry stream.
    for (let i=0; i<20; i++) {
      const expected = await position();
      const actual = await mark.boundingBox();
      if (actual && near(actual,expected)) return;
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())));
    }
    assert.fail(JSON.stringify({expected:await position(),actual:await mark.boundingBox()}));
  };
  return {select,verify,open};
}
