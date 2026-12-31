import { saveShape, summary, toggleElement } from '../shell/svelte/src/selection/shapes.js';
import { hoverLabel } from '../shell/svelte/src/selection/labels.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSelection } from '../shell/svelte/src/selection/port.ts';
import { collectCandidates } from '../shell/svelte/src/selection/match.ts';
import { geometrySource, locate } from '../shell/svelte/src/selection/geometry.ts';
import type { CommentLayerFrameSource, FrameSourceGeometry } from '@sentropic/design-system-svelte';
import type { SelectionPort } from '../shell/svelte/src/selection/port.ts';
import type { ReviewAnchor, Point } from '../core/src/review/anchor.ts';

const points: Point[] = [[0,0],[1,0],[1,1],[0,1]];
const cell = {
  id: '', role: 'cell', text: 'Activity', path: '#table > tr > td',
  table: {
    path: '#table', row: 1, column: 1, rowSpan: 1, columnSpan: 1,
    rowHeader: 'Reply', columnHeader: 'Desktop', columnKey: '', rowKey: '',
  },
};
const box = { left: 20, top: 60, width: 100, height: 28 };
const anchor: ReviewAnchor = {
  kind: 'rect', context: { version:'v1', width:390, height:700, theme:'light', zoom:1 },
  container: { path:'#table', points }, elements:[{ ...cell, share:1, points }],
};
import { encodeAnchor, ReviewFrameHost } from '@sentropic/design-system-review-core';
const target = { t:'element' as const, v:'v1', sel:'#table' };
const pick = { type:'pick', serial:1, anchor, box, choices:[], targets:[target] };
const parse = (data: unknown, serial: number | null = 1) => parseSelection(JSON.stringify(data),'v1',serial,'rect',390,700);

test('only the current frame, origin and challenge can receive a review port', () => {
  const frameWindow = {}, targetOrigin = 'https://raw.example.test';
  const host = new ReviewFrameHost({frameWindow,targetOrigin,release:'v1'});
  const {protocol,nonce} = host.beginHandshake();
  const data = {protocol,nonce,kind:'ready'};
  const ready = {source:frameWindow,origin:targetOrigin,data,portCount:0};
  for (const forged of [
    {...ready,source:{}}, {...ready,origin:'https://other.example.test'},
    {...ready,data:{...data,nonce:'A'.repeat(nonce.length)}}, {...ready,portCount:1},
    {...ready,data:{...data,body:'forged'}}, {...ready,data:pick},
  ]) assert.equal(host.handleWindowEvent(forged).outcome,'ignored');
  assert.equal(host.handleWindowEvent(ready).outcome,'send-bind');
  assert.equal(host.handleWindowEvent(ready).outcome,'ignored');
  host.close('session-ended');
  assert.equal(host.handleWindowEvent(ready).outcome,'ignored');
});

test('structural hover labels omit table contents and keep names within 40 characters', () => {
  const fr = (s: string) => s;
  assert.equal(hoverLabel({...cell,role:'table'},fr),'Tableau');
  assert.equal(hoverLabel({...cell,role:'column'},fr),'Colonne · Desktop');
  assert.equal(hoverLabel({...cell,role:'section',text:'é'.repeat(60)},fr),'Section · '+'é'.repeat(40));
});

test('a column is complete when every retained cell reaches 90 percent', () => {
  for (const share of [.85,.9,.97]) {
    const shape = {...anchor, elements:[anchor.elements[0],{...anchor.elements[0],share,path:'#second'}]};
    const label = () => summary(shape,(fr:string) => fr);
    assert.equal(label().includes('en partie'),share === .85);
    shape.elements[1].excluded = true;
    assert.doesNotMatch(label(),/en partie/);
  }
});

test('the table edge yields to cell interiors and neighbouring text', async () => {
  const { tableEdge } = await import(new URL('../shell/svelte/src/selection/blocks.js', import.meta.url).href);
  const table = {
    getBoundingClientRect: () => ({ left:20, right:120, top:60, bottom:100 }),
    ownerDocument: {
      caretPositionFromPoint: () => ({ offsetNode:{ nodeType:3, length:4 }, offset:2 }),
      createRange: () => ({
        setStart() {}, setEnd() {},
        getClientRects: () => [{ left:40, right:60, top:45, bottom:57 }],
      }),
    },
  };
  const hit = (x: number, y: number, previous?: typeof table) => tableEdge([table],x,y,previous);
  for (const [x,y] of [[16,80],[124,80],[70,56],[70,104],[24,80],[70,50]]) {
    assert.equal(hit(x,y),table);
  }
  assert.equal(hit(70,80),undefined);
  assert.equal(hit(25,80),undefined);
  assert.equal(hit(25,80,table),table);
  assert.equal(hit(9,80),undefined);
  assert.equal(hit(9,80,table),table);
  assert.equal(hit(7,80,table),undefined);
  assert.equal(hit(50,56,table),undefined);
});

test('only an armed, bounded selection from the active viewport can open a draft', () => {
  const stable = { ...target, aid:'stable-id' };
  const result = parse({ ...pick, choices:[cell,cell], targets:[target,stable] });
  assert.ok(result?.type === 'pick');
  assert.deepEqual(result.keys, [encodeAnchor(target),encodeAnchor(stable)]);
  assert.equal(parse(pick,null), undefined);
  assert.equal(parse(pick,2), undefined);
  for (const data of [
    { ...pick, near:[{ ...cell, box, html:'bad' }] }, { ...pick, near:[null] }, { ...pick, near:Array(65).fill({...cell,box}) },
    { ...pick, body:'untrusted' }, { ...pick, type:'submit' }, { ...pick, choices:[null] },
    { ...pick, targets:[] }, { ...pick, targets:[null] }, { ...pick, targets:[{...target,v:'v2'}] },
    { ...pick, targets:[{...target,sel:'unsafe *'}] }, { ...pick, targets:[target,target] },
    { ...pick, targets:[{...target,t:'text'}] }, { ...pick, targets:[{...target,body:'untrusted'}] },
    { ...pick, targets:[{...target,aid:123}] }, { ...pick, targets:[{...target,aid:'字'.repeat(512)}] },
    { ...pick, box:{ ...box, top:-30 } }, { ...pick, box:{ ...box, width:-1 } },
    { ...pick, box:{ ...box, left:390 } }, { ...pick, box:{ ...box, x:0 } },
    { ...pick, anchor:{ ...anchor, kind:'block' } },
    { ...pick, anchor:{ ...anchor, context:{ ...anchor.context, version:'v2' } } },
    { ...pick, anchor:{ ...anchor, context:{ ...anchor.context, width:1440 } } },
    { ...pick, anchor:{ ...anchor, image:'<svg/>' } },
    { type:'view', items:[{ ...cell, box, html:'<input>' }] },
    { type:'view', items:[{ ...cell, box:{ ...box, top:Infinity } }] },
    { type:'view', items:[null] }, { type:'ready', extra:0 }, { type:'cancel', serial:1, body:'x' },
    { type:'hover', serial:1, item:{ ...cell, role:'a'.repeat(100) }, box },
  ]) assert.equal(parse(data), undefined);
  // The page rounds a fractional frame size on its own: one pixel apart is the same frame, two are not.
  const sized = (width:number,height:number) => parse({...pick,anchor:{...anchor,context:{...anchor.context,width,height}}})?.type;
  for (const [width,height] of [[389,700],[391,700],[390,699],[390,701],[389,701]]) assert.equal(sized(width,height),'pick');
  for (const [width,height] of [[388,700],[392,700],[390,698],[390,702]]) assert.equal(sized(width,height),undefined);
  assert.equal(parseSelection('{', 'v1', 1, 'rect',390,700),undefined);
  assert.equal(parseSelection(pick, 'v1', 1, 'rect',390,700),undefined);
  assert.equal(parseSelection(' '.repeat(510001), 'v1', 1, 'rect',390,700),undefined);
});

test('a viewport belongs to the current watch and requires bounded elements', () => {
  const view = (serial: number, items: unknown[], watch: number | null) =>
    parseSelection(JSON.stringify({ type:'view', serial, items }),'v1',null,'rect',390,700,watch);
  const item = { ...cell, box };
  assert.equal(view(1,[item],1)?.type,'view');
  const constrained = (limited: unknown, items: unknown[]) => parseSelection(
    JSON.stringify({ type:'view', serial:1, limited, items }), 'v1', null, 'block',390,700,1);
  assert.deepEqual(constrained(true,[]),{type:'view',items:[],limited:true});
  assert.equal(constrained('yes',[]),undefined);
  assert.equal(constrained(true,[item]),undefined);
  assert.equal(view(1,[item],null),undefined);
  assert.equal(view(1,[item],2),undefined);
  for (const bad of [null,{ ...item, html:'x' },{ ...item, box:{ ...box, top:Infinity } }]) {
    assert.equal(view(1,[bad],1),undefined);
  }
});

test('a held view refreshes boxes without settling its watch', () => {
  const item = { ...cell, box };
  const parseView = (data: unknown) => parseSelection(
    JSON.stringify(data),'v1',null,'block',390,700,1);
  assert.deepEqual(parseView({type:'view',serial:1,items:[item],held:true}),
    {type:'view',items:[item],limited:false,held:true});
  assert.equal(parseView({type:'view',serial:1,items:[item],held:false}),undefined);
  assert.equal(parseView({type:'view',serial:1,items:[],limited:true,held:true}),undefined);
  assert.equal(parseView({type:'view',serial:2,items:[item],held:true}),undefined);
});

test('a late duplicate prevents a pin and a truncated survey cannot release candidates', () => {
  const ref = {id:'',role:'paragraph',text:'Same',path:'p:nth-of-type(1)'};
  const late = {...ref,path:'p:nth-of-type(501)'};
  const unrelated = {...ref,text:'Other',path:'p:nth-of-type(2)'};
  const collect = collectCandidates([ref]);
  assert.equal(collect(0,[ref],false),undefined);
  for (let offset=1;offset<501;offset+=50)
    assert.equal(collect(offset,Array(50).fill(unrelated),false),undefined);
  assert.deepEqual(collect(501,[late],true),[0,501]);
  const saved: ReviewAnchor = {...anchor,kind:'block',elements:[{...ref,points,share:1}]};
  assert.equal(locate([{...ref,box},{...late,box}],saved),undefined);
  const broken = collectCandidates([ref]);
  broken(0,[ref],false);
  assert.equal(broken(2,[],true),undefined);
  const batch = (refs:unknown[],serial=4) => parseSelection(JSON.stringify({
    type:'index',revision:1,offset:0,done:true,serial,refs,
  }),'v1',null,'block',390,700,4);
  assert.equal(batch([ref])?.type,'index');
  assert.equal(batch([ref],3),undefined);
  assert.equal(batch([{...ref,body:'bad'}]),undefined);
  assert.equal(batch(Array(97).fill(ref)),undefined);
});

test('candidate overflow keeps late cells, their table and real duplicates across batches', () => {
  for (const count of [255,256,257,5000]) {
    const collect = collectCandidates([cell]);
    const unrelated = {...cell,text:'Other',path:'#other'};
    const table = {id:'',role:'table',text:'',path:cell.table.path};
    for (let offset=0;offset<count;offset+=96)
      collect(offset,Array(Math.min(96,count-offset)).fill(unrelated),false);
    const duplicate = {...cell,path:'#again'};
    const indices = collect(count,[table,cell,duplicate],true)!;
    assert.deepEqual(indices.slice(-3),[count,count+1,count+2]);
    assert.ok(indices.length<=256);
    assert.equal(locate([{...cell,box},{...duplicate,box}],anchor),undefined);
  }
});

test('a complete survey can end on either side of a batch, never past the document budget', () => {
  for (const count of [95,96,97,1023,1024,1025,199999,200000,200001]) {
    const collect = collectCandidates([cell]);
    const unrelated = {role:'paragraph',text:'Skip',path:'p',id:''};
    for (let offset=0;offset<count-1;offset+=96)
      collect(offset,Array(Math.min(96,count-1-offset)).fill(unrelated),false);
    const indices = collect(count-1,[cell],true);
    if (count>200000) assert.equal(indices,undefined);
    else {
      assert.equal(indices?.at(-1),count-1);
      assert.equal(indices?.length,count<=96?count:1);
    }
  }
});

test('the entire original snapshot can match by path without exposing a partial result', () => {
  for (const count of [999,1000,1001]) {
    const refs = Array.from({length:count},(_,i)=>({
      id:'',role:'paragraph',path:'p:nth-of-type('+(i+1)+')',text:'Line '+i,
    }));
    const collect = collectCandidates(refs);
    for (let offset=0;offset<count;offset+=96)
      assert.equal(collect(offset,refs.slice(offset,offset+96),false),undefined);
    assert.deepEqual(collect(count,[],true),count<=1000 ? refs.map((_,i)=>i) : []);
  }
});

test('local paths stop after the last permitted ancestor or sibling', async () => {
  const {pathOf} = await import(new URL('../shell/svelte/src/selection/blocks.js',import.meta.url).href);
  const root = {};
  for (const n of [255,256,257,8191,8192,8193]) {
    const depth = n<1000;
    let node: object = root;
    for (let i=0;i<n;i++) node = {localName:'div',parentNode:root,parentElement:depth?node:root,
      previousElementSibling:depth || !i ? null : node};
    if (n>(depth?256:8192)) assert.throws(()=>pathOf(root,node),/Traversal budget/);
    else assert.ok(pathOf(root,node));
  }
});

test('projection follows a labeled column and refuses ambiguous or removed cells', () => {
  const target = { ...cell, box };
  assert.deepEqual(locate([target],anchor)?.box, box);
  const moved = { ...target, path:'#table > tr > td:nth-child(3)', table:{ ...cell.table, column:2 },
    box:{ ...box, left:120, top:170, height:56 } };
  assert.deepEqual(locate([moved],anchor)?.box, moved.box);
  assert.equal(locate([target,moved],anchor), undefined);
  assert.equal(locate([{ ...target, table:{ ...cell.table, rowHeader:'Search' } }],anchor),undefined);
  assert.equal(locate([],anchor), undefined);
});

test('a repeated line elsewhere on a long page cannot take a windowed mark', () => {
  const target = {id:'',role:'paragraph',text:'Reading',path:':scope > p:nth-of-type(2180)'};
  const saved: ReviewAnchor = {...anchor,kind:'block',elements:[{...target,points,share:1}]};
  assert.deepEqual(locate([{...target,box}],saved)?.box,box);
  for (const change of [{path:':scope > p:nth-of-type(5)'},{text:'Revised'},{path:'p:nth-of-type(2180)'}]) {
    assert.equal(locate([{...target,...change,box}],saved),undefined);
  }
});

test('opening a drawing beyond the watch budget reveals it without increasing the active set', () => {
  const entries = Array.from({length:130},(_,handle)=>({handle,sectionKey:'shared'}));
  let revealed = -1;
  const base = {
    setWatch: () => ({accepted:[],dropped:[]}),
    subscribeGeometry: () => () => {},
  } as unknown as CommentLayerFrameSource;
  const port = { reveal(index:number) { revealed = index; } } as SelectionPort;
  const frame = {clientWidth:390,clientHeight:700} as HTMLIFrameElement;
  const geometry = geometrySource(base,port,frame,()=>anchor);
  const admission = geometry.source.setWatch(entries);
  assert.deepEqual(admission.dropped,[]);
  let rows: FrameSourceGeometry[] = [];
  geometry.source.subscribeGeometry(next => { rows = next; });
  geometry.update([{...cell,box}],false);
  assert.equal(rows.length,128);
  for (const handle of [129,128,0]) {
    revealed = -1;
    geometry.source.reveal(handle);
    assert.equal(revealed,0);
    assert.equal(rows.length,128);
    assert.ok(rows.some(row=>row.handle===handle && row.state==='visible'));
  }
});

test('idle survey paths count hidden siblings without walking backwards for each paragraph', async () => {
  const {walk} = await import(new URL('../shell/svelte/src/selection/survey.js',import.meta.url).href);
  const root = {getBoundingClientRect:()=>box};
  const ownerDocument = {createTreeWalker:()=>({nextNode:()=>null}),defaultView:{getComputedStyle:()=>({visibility:'visible'})}};
  const children = ['p','div','p','p'].map((localName,index)=>({
    nodeType:1, localName, id:'', parentElement:root, parentNode:root, hidden:index<2,ownerDocument,
    children:[], getBoundingClientRect:()=>box, getAttribute:()=>null, closest:()=>null, innerText:'Paragraph',
    get previousElementSibling(): never { throw new Error('Repeated sibling scan'); },
  }));
  children.forEach((child,i)=>Object.assign(child,{nextSibling:children[i+1]}));
  Object.assign(root,{children,firstChild:children[0]});
  const items: {path:string}[] = [];
  const view = {root,origin:box,positions:new WeakMap(),items,byNode:new Map()};
  assert.equal([...walk(view)].length,4);
  assert.deepEqual(items.map(item=>item.path),['p:nth-of-type(2)','p:nth-of-type(3)']);
});

test('a shallow path also stops when counting too many siblings', async () => {
  const {pathOf} = await import(new URL('../shell/svelte/src/selection/blocks.js',import.meta.url).href);
  const root = {};
  let visits = 0;
  const node = {localName:'p',parentNode:root,parentElement:root,
    get previousElementSibling(): object | null { return ++visits<10000 ? this : null; }};
  assert.throws(()=>pathOf(root,node),/Traversal budget/);
  assert.ok(visits<10000);
});

test('word measurement is bounded across the stroke even if the clock stalls', t => {
  t.mock.method(performance,'now',()=>0);
  let reads = 0;
  const root = {};
  const node = {
    parentElement:root, getBoundingClientRect:()=>box, childNodes:[{nodeType:3,data:'a '.repeat(50000)}],
    ownerDocument:{
      defaultView:{getComputedStyle:()=>({visibility:'visible'})},
      createRange:()=>({setStart() {}, setEnd() {}, getClientRects() { reads++; return []; }}),
    },
  };
  const view = {root:root as Element, items:[{...cell,node:node as unknown as Element,box}]};
  assert.throws(()=>saveShape(view,'rect',[[20,60],[21,60],[21,88],[20,88]],anchor.context),/Drawing budget/);
  assert.ok(reads>0 && reads<=8192);
});

test('manual edits respect the element cap and keep at least one covered element', () => {
  let shape = anchor;
  const item = (index: number) => ({...cell, path:'block-'+index, box:{ ...box,left:200 }});
  for (let i=0;i<31;i++) shape = toggleElement(shape,item(i),points);
  assert.equal(shape.elements.length,32);
  assert.equal(toggleElement(shape,item(31),points),shape);
  assert.equal(toggleElement(shape,{...cell,box},points),shape);
  shape = toggleElement(shape,item(30),points);
  assert.equal(shape.elements.length,31);
  assert.equal(toggleElement(shape,item(31),points).elements.length,32);
});

for (const step of ['words','preview']) {
  test('drawing stops at 256 nested elements while measuring '+step, async ()=>{
    const {preview} = await import(new URL('../shell/svelte/src/selection/preview.js',import.meta.url).href);
    const noop = ()=>{};
    const context = {fillRect:noop,scale:noop,translate:noop,beginPath:noop,lineTo:noop,closePath:noop,fill:noop,stroke:noop};
    const ownerDocument = {
      defaultView:{getComputedStyle:()=>({visibility:'visible'})},
      createRange:()=>({}),createElement:()=>({getContext:()=>context}),
    };
    const root = {ownerDocument};
    Object.assign(ownerDocument,{body:root});
    const element = () => ({nodeType:1,ownerDocument,childNodes:[] as Element[],getBoundingClientRect:()=>box});
    const node = {...element(),parentElement:root};
    let current: ReturnType<typeof element> = node;
    for (let i=0;i<256;i++) {
      const child = element();
      current.childNodes.push(child as unknown as Element);
      current = child;
    }
    const view = {root:root as unknown as Element, origin:{left:0,top:0},items:[{...cell,node:node as unknown as Element,box}]};
    const points: Point[] = [[20,60],[21,60],[21,88],[20,88]];
    assert.throws(()=>step==='words' ? saveShape(view,'rect',points,anchor.context) : preview(view,points,true),/depth/);
  });
}
