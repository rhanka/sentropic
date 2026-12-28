import assert from 'node:assert/strict';
import { test } from 'node:test';
import { geometrySource } from '../shell/svelte/src/selection/geometry.ts';
import type { CommentLayerFrameSource, FrameSourceGeometry } from '@sentropic/design-system-svelte';
import type { Point, ReviewAnchor } from '../core/src/review/anchor.ts';

const frame = {clientWidth:352,clientHeight:310} as HTMLIFrameElement;
function unavailable(failed:boolean) {
  return {
    setWatch: (entries:{handle:number}[])=> failed
      ? {accepted:[], dropped:entries.map(({handle})=>({handle,reason:'unattached-edition'}))}
      : {accepted:entries,dropped:[]},
    subscribeGeometry: ()=>()=>{},
  } as unknown as CommentLayerFrameSource;
}

test('whole release gets its own geometry even without agent, index or document root', () => {
  for (const failed of [true,false]) {
    let reveals = 0;
    const layer = geometrySource(unavailable(failed),{
      reveal() { assert.fail('unexpected element'); },
      revealPage() { reveals++; },
    },frame,handle=>handle===1?'page':undefined);
    const entry = {handle:1,sectionKey:'whole'};
    const other = {handle:0,sectionKey:'legacy'};
    const {accepted} = layer.source.setWatch([other,entry]);
    assert.ok(accepted.includes(entry));
    assert.equal(accepted.includes(other),!failed);
    let rows: readonly FrameSourceGeometry[] = [];
    const unsubscribe = layer.source.subscribeGeometry(next=>{rows=next;});
    for (const stage of ['mount','pending','empty']) {
      if (stage!=='mount') layer.update([],stage==='pending');
      assert.deepEqual(rows,[{handle:1,state:'visible',rect:{x:0,y:0,width:352,height:310}}]);
    }
    layer.source.reveal(1);
    assert.equal(reveals,1);
    unsubscribe();
  }
});

test('partial selections reveal their centroid even inside a short element', () => {
  const points:Point[] = [[.25,.1],[.8,.1],[.8,.3],[.25,.3]];
  const element = {role:'img',id:'',text:'Chart',path:'#chart'};
  const anchor: ReviewAnchor = {
    context:{version:'v1',width:352,height:310,zoom:1,theme:'light'},
    elements:[{...element,points,share:.11}],container:{path:element.path,points},kind:'rect',
  };
  const reveals:unknown[] = [];
  const layer = geometrySource(unavailable(false),{
    reveal(index,fraction) { reveals.push([index,fraction]); },
  },frame,()=>anchor);
  layer.source.setWatch([{handle:0,sectionKey:'selection'}]);
  layer.source.reveal(0);
  assert.deepEqual(reveals,[]);
  layer.update([{...element,box:{left:20,top:40,width:200,height:100}}],false);
  assert.deepEqual(reveals,[[0,.2]]);
});

test('an interrupted label is never committed as an empty or partial match', async () => {
  const {finishLabels} = await import(new URL('../shell/svelte/src/selection/measure.js',import.meta.url).href);
  const root = {};
  const globals = globalThis as unknown as {document?: unknown};
  const doc = globals.document;
  globals.document = {body:root};
  try {
    let steps = 0;
    function* label() { while (steps++ < 1000) yield; return 'late'; }
    const item = {node:{isConnected:true},text:''};
    const view = {root,pending:[[item,label()]]};
    assert.equal(await finishLabels(view,new AbortController().signal),false);
    assert.ok(steps<=256);
    assert.equal(item.text,'');
    item.node.isConnected=false;
    assert.equal(await finishLabels(view,new AbortController().signal),false);
  } finally { if(doc===undefined) delete globals.document; else globals.document=doc; }
});

test('skipped nodes consume slice time without exhausting the reference budget', async () => {
  const {survey} = await import(new URL('../shell/svelte/src/selection/survey.js',import.meta.url).href);
  const root = {getBoundingClientRect:()=>({left:0,top:0,width:352,height:310})};
  function* visits(view:{items:unknown[]}) {
    for(let i=0;i<=200000;i++) yield;
    view.items.push({});
    yield {role:'paragraph'};
  }
  const complete = (walk:unknown) => new Promise<boolean>(resolve=>{
    survey(root,()=>{},(view:unknown)=>resolve(!!view),walk);
  });
  assert.equal(await complete(visits),true);
  assert.equal(await complete(function*(view:{items:unknown[]}){view.items.length=200001;yield;}),false);
  assert.equal(await complete(function*(){for(let i=0;i<=1_000_000;i++) yield;}),false);
});

test('only the active untouched block choice may use the viewport from before the sheet opened', async t => {
  const { selectionPort } = await import('../shell/svelte/src/selection/port.ts');
  const receiver = { onmessage:undefined as undefined | ((event:object)=>void), postMessage() {}, close() {} };
  for (const [key,value] of Object.entries({
    MessageChannel:class { port1=receiver; port2={}; },
    document:{documentElement:{dataset:{}}},
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{
      if (original) Object.defineProperty(globalThis,key,original);
      else Reflect.deleteProperty(globalThis,key);
    });
  }
  const surface = {clientWidth:352, clientHeight:350, isConnected:true, contentWindow:{postMessage(){}}};
  const received:string[] = [];
  const port = selectionPort(surface as unknown as HTMLIFrameElement, 'https://raw.test','v1', result=>{
    if (result.type==='pick') received.push(result.anchor.elements[0].text);
  });
  const deliver = (payload:object) => receiver.onmessage!({isTrusted:true,ports:[],data:JSON.stringify(payload)});
  deliver({type:'ready'});
  port.arm('block','fr');
  function choose(text: string, height=350, serial=1) {
    const ref = {role:'paragraph',id:'',path:'#target',text};
    const points = [[0,0],[1,0],[1,1],[0,1]];
    deliver({type:'pick',serial,box:{left:10,top:20,width:160,height:24},choices:[ref],
      targets:[{t:'element',v:'v1',sel:ref.path}],
      anchor:{kind:'block',context:{version:'v1',width:352,height,zoom:1,theme:'light'},
        container:{path:ref.path,points},elements:[{...ref,points,share:1}]}});
  }
  choose('first');
  surface.clientHeight=592;
  choose('second');
  choose('wrong height',351);
  choose('wrong serial',350,0);
  surface.clientWidth=353;
  choose('wrong width');
  surface.clientWidth=352;
  port.stop();
  choose('locked');
  port.arm('block','fr');
  choose('prior viewport',350,2);
  choose('new choice',592,2);
  port.close();
  assert.deepEqual(received,['first','second','new choice']);
});
