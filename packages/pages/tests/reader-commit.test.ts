import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommentsContext } from '../shell/svelte/src/reader-comments.ts';
import { AI_ATTRIBUTION, PAGE_ATTRIBUTION } from '../core/src/review/origin.ts';

test('a confirmed comment is usable without rereading the page and a retry uses the same writes', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
  t.after(()=>{
    if(storage) Object.defineProperty(globalThis,'localStorage',storage);
    else Reflect.deleteProperty(globalThis,'localStorage');
  });
  const {openReaderComments} = await import('../shell/svelte/src/reader-comments.ts');
  const scope = {tenantId:'tenant',workspaceId:'workspace'};
  const bodyCodec = {format:'text',codecId:'text',specDigest:'digest',extensions:[] as readonly string[]};
  const ctx = {scope,releaseId:'edition',principal:'reader',resource:{scope,kind:'page',id:'page',namespace:'pages'},
    attribution:{},bodyCodec,canComment:true,lifecycle:true} as CommentsContext;
  const client = openReaderComments('page','edition',ctx);
  const originalFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const writes: string[] = [];
  let interrupted = true;
  let receiptPrincipal = 'reader';
  let bareReceipt = false;
  let receiptMutator: ((receipt: Record<string, any>) => void) | null = null;
  let holdList = false;
  let listHeld = false;
  let releaseList: (() => void) | undefined;
  const gate = new Promise<void>((resolve)=>{releaseList=resolve;});
  const json = (body: unknown) => Response.json(body);
  // A minimal valid listing: one seed thread by the reader. It also seeds
  // the label cache the receipt path needs for the reader's own name.
  const seedResource = {
    records: [
      {kind:'annotation-revision',annotationId:'annotation-1',hash:'annotation-hash',secondary:[],
        visualAnchors:[{anchor:{kind:'ui',resource:{scope,namespace:'artifacts',kind:'artifact',id:'page'},surfaceKey:'root'}}]},
      {kind:'thread-structure-revision',threadId:'thread-seed',annotationId:'annotation-1',hash:'structure-hash'},
    ],
    nextCursor:null,
  };
  const seedComments = {
    records: [
      {kind:'comment-revision',commentId:'seed-1',threadId:'thread-seed',parentCommentId:null,
        body:{text:'Seed',codec:bodyCodec},hash:'seed-hash',
        provenance:{registration:{principal:'reader',registeredAt:1000}}},
    ],
    states:[{author:'reader',createdAt:1000,editedAt:null}],
    nextCursor:null,
  };
  globalThis.fetch = async (url,init)=>{
    const target = String(url);
    if (init?.method === 'GET') {
      if (target.includes('/labels')) return json({reader:'Reader One'});
      if (target.includes('/lifecycle')) return json({records:[],nextCursor:null});
      if (target.includes('by-resource')) {
        if (holdList) { holdList = false; listHeld = true; await gate; }
        return json(seedResource);
      }
      return json(seedComments);
    }
    assert.equal(init?.method,'POST');
    const body = String(init.body);
    const {content} = JSON.parse(body);
    writes.push(body);
    if (target.endsWith('/annotations')) return json({hash:'annotation'});
    if (target.endsWith('/threads')) return json({hash:'structure'});
    if (target.includes('/revisions')) return json({hash:'edited'});
    if (interrupted) {
      interrupted=false;
      throw new TypeError('connection lost');
    }
    if (bareReceipt) return json({hash:'old server'});
    const receipt: Record<string, any> = {...content,scope,kind:'comment-revision',hash:'revision',
      link:{sequence:1,previousHash:null},
      provenance:{registration:{registeredAt:1000,principal:receiptPrincipal}}};
    receiptMutator?.(receipt);
    return json(receipt);
  };
  const seeded = await client.list();
  assert.deepEqual(seeded.map((entry)=>entry.body),['Seed']);
  const draft = {sectionKey:'root',body:'Start',target:{kind:'artifact' as const,id:'page'},
    reviewAnchor:{kind:'block' as const,context:{version:'edition',theme:'light' as const,width:390,height:844,zoom:1},
      container:{path:'#target',points:[]},elements:[]}};
  await assert.rejects(client.create(draft),/connection lost/);
  const row = await client.create(draft);
  assert.deepEqual(writes.slice(0,3),writes.slice(3));
  assert.equal(row?.body,'Start');
  assert.equal(row?.reviewAnchor,draft.reviewAnchor);
  const reply = await client.reply(row!.threadId,'Response');
  assert.equal(reply?.body,'Response');
  assert.equal(reply?.threadId,row?.threadId);
  assert.equal(reply?.target.sectionKey,'root');
  assert.equal(writes.length,7);
  await client.edit(row!.id,'Update');
  assert.equal(JSON.parse(writes[7]).expected.revisionHash,'revision');
  // No list reads for a busy release, even when addressing the first
  // thread again after more than two full windows of live pins.
  for (let i=1; i<300; i++) {
    const next = await client.create({...draft,body:'Message '+i});
    assert.equal(next?.body,'Message '+i);
  }
  assert.equal((await client.reply(row!.threadId,'Last'))?.threadId,row!.threadId);
  assert.equal(writes.length,8+299*3+1);
  bareReceipt = true;
  assert.equal(await client.reply(row!.threadId,'Missing receipt'),undefined);
  bareReceipt = false;

  // A listing that started before a commit must not discard the commit's
  // pins: the reply stays editable against the receipt hash afterwards.
  holdList = true;
  const listing = client.list();
  for (let i=0; i<200 && !listHeld; i++) await new Promise((resolve)=>setTimeout(resolve,0));
  assert.ok(listHeld,'listing reached the held read');
  const raced = await client.reply(row!.threadId,'Raced reply');
  assert.equal(raced?.body,'Raced reply');
  releaseList!();
  await listing;
  await client.edit(raced!.id,'Raced edit');
  assert.equal(JSON.parse(writes.at(-1)!).expected.revisionHash,'revision');
  assert.equal((await client.reply(row!.threadId,'After race'))?.body,'After race');

  // Every receipt field the commit relies on is checked: one mismatch
  // anywhere and the row comes from the ordinary listing instead.
  const mismatches: Array<[string, (receipt: Record<string, any>) => void]> = [
    ['sequence', (receipt) => { receipt.link.sequence = 2; }],
    ['previous hash', (receipt) => { receipt.link.previousHash = 'earlier'; }],
    ['numeric hash', (receipt) => { receipt.hash = 42; }],
    ['codec', (receipt) => { receipt.body = {...receipt.body,codec:{...bodyCodec,format:'other'}}; }],
  ];
  for (const [name, mutate] of mismatches) {
    receiptMutator = mutate;
    assert.equal(await client.reply(row!.threadId,'Mismatch '+name),undefined,name);
  }
  receiptMutator = null;
});

test('approval posts the displayed text and rejects a stale displayed revision', async t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const { openReaderComments } = await import('../shell/svelte/src/reader-comments.ts');
  const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
  const resource = { scope, kind: 'artifact', id: 'page', namespace: 'artifacts' };
  const bodyCodec = { format: 'text', codecId: 'text', specDigest: 'digest', extensions: [] };
  const client = openReaderComments('page', 'edition', { scope, resource, releaseId: 'edition',
    principal: 'reader', bodyCodec, attribution: PAGE_ATTRIBUTION, canComment: true, lifecycle: true });
  const listing = (records: object[]) => Response.json({ records, nextCursor: null });
  const revision = { kind: 'comment-revision', commentId: 'message', threadId: 'thread', parentCommentId: null,
    body: { text: 'The displayed text.', codec: bodyCodec }, hash: 'first',
    provenance: { attribution: AI_ATTRIBUTION, registration: { principal: 'reader', registeredAt: 1000 } } };
  let writes = 0;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      writes++;
      assert.ok(path.endsWith('/message/revisions'));
      const request = JSON.parse(String(init.body));
      assert.deepEqual(request.expected, { kind: 'revision', revisionHash: 'first' });
      assert.deepEqual(request.content.body, { text: 'The displayed text.', codec: bodyCodec });
      assert.deepEqual(request.content.provenance.attribution, PAGE_ATTRIBUTION);
      return Response.json({ code: 'conflict' }, { status: 409 });
    }
    if (path.includes('/labels')) return Response.json({ reader: 'Maya' });
    if (path.includes('/lifecycle')) return listing([]);
    if (path.includes('by-resource')) return listing([
      { kind: 'annotation-revision', annotationId: 'annotation', hash: 'anchor-hash', secondary: [],
        visualAnchors: [{ anchor: { kind: 'ui', resource, surfaceKey: 'root' } }] },
      { kind: 'thread-structure-revision', threadId: 'thread', annotationId: 'annotation', hash: 'structure-hash' },
    ]);
    return listing([revision]);
  };
  const [displayed] = await client.list();
  assert.equal(displayed.origin, 'ai');
  await assert.rejects(client.approve(displayed.id, displayed.revision!, displayed.body), { status: 409 });
  revision.hash = 'second';
  revision.body.text = 'The replacement text.';
  const [current] = await client.list();
  assert.equal(current.body, 'The replacement text.');
  await assert.rejects(client.approve(displayed.id, displayed.revision!, displayed.body), { status: 409 });
  assert.equal(writes, 1);
});

test('a first comment by an unlabelled reader is shown at once under the reader name', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
  t.after(()=>{
    if(storage) Object.defineProperty(globalThis,'localStorage',storage);
    else Reflect.deleteProperty(globalThis,'localStorage');
  });
  const {openReaderComments} = await import('../shell/svelte/src/reader-comments.ts');
  const scope = {tenantId:'tenant',workspaceId:'workspace'};
  const bodyCodec = {format:'text',codecId:'text',specDigest:'digest',extensions:[] as readonly string[]};
  const ctx = {scope,releaseId:'edition',principal:'newcomer',resource:{scope,kind:'page',id:'page',namespace:'pages'},
    attribution:{},bodyCodec,canComment:true,lifecycle:true} as CommentsContext;
  const client = openReaderComments('page','edition',ctx);
  const originalFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const writes: string[] = [];
  globalThis.fetch = async (url,init)=>{
    assert.equal(init?.method,'POST');
    const target = String(url);
    const {content} = JSON.parse(String(init.body));
    writes.push(String(init.body));
    if (target.endsWith('/annotations')) return Response.json({hash:'annotation'});
    if (target.endsWith('/threads')) return Response.json({hash:'structure'});
    return Response.json({...content,scope,kind:'comment-revision',hash:'revision',
      link:{sequence:1,previousHash:null},
      provenance:{registration:{registeredAt:1000,principal:'newcomer'}}});
  };
  const draft = {sectionKey:'root',body:'First',target:{kind:'artifact' as const,id:'page'},
    reviewAnchor:{kind:'block' as const,context:{version:'edition',theme:'light' as const,width:390,height:844,zoom:1},
      container:{path:'#target',points:[]},elements:[]}};
  // The receipt is valid and this reader has no cached label: the row is
  // shown at once under the reader name (Vous), with no listing, so the
  // comment stays visible even when the listing keeps failing.
  const first = await client.create(draft);
  assert.equal(first?.body,'First');
  assert.equal(writes.length,3, 'the comment was still committed exactly once');
});
