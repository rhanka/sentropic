import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommentsContext } from '../shell/svelte/src/reader-comments.ts';
import { AI_APPROVED_NEW_TEXT_ATTRIBUTION, AI_ATTRIBUTION, PAGE_ATTRIBUTION } from '../core/src/review/origin.ts';

test('a confirmed comment is usable without rereading the page and a retry uses the same writes', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(key:string)=>key==='locale'?'fr':null}});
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
  // A minimal valid listing: one seed thread by the reader.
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

test('an AI edit receipt shows the approval even when the following listing fails', async t => {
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
  let edited = false;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      edited = true;
      return Response.json({ hash: 'edited', provenance: { attribution: AI_APPROVED_NEW_TEXT_ATTRIBUTION,
        registration: { principal: 'reader', registeredAt: 2000 } } });
    }
    if (edited) return Response.json({ code: 'unavailable' }, { status: 503 });
    if (path.includes('/labels')) return Response.json({ reader: 'Maya' });
    if (path.includes('/lifecycle')) return listing([]);
    if (path.includes('by-resource')) return listing([
      { kind: 'annotation-revision', annotationId: 'annotation', hash: 'anchor-hash', secondary: [],
        visualAnchors: [{ anchor: { kind: 'ui', resource, surfaceKey: 'root' } }] },
      { kind: 'thread-structure-revision', threadId: 'thread', annotationId: 'annotation', hash: 'structure-hash' },
    ]);
    return listing([{ kind: 'comment-revision', commentId: 'message', threadId: 'thread', parentCommentId: null,
      body: { text: 'Original text.', codec: bodyCodec }, hash: 'original',
      provenance: { attribution: AI_ATTRIBUTION, registration: { principal: 'reader', registeredAt: 1000 } } }]);
  };
  const [original] = await client.list();
  assert.equal(original.origin, 'ai');
  const row = await client.edit(original.id, 'Edited text.');
  await assert.rejects(client.list(), { status: 503 });
  assert.equal(row?.origin, 'ai_approved');
  assert.deepEqual(row?.approval, { by: 'reader', at: new Date(2000).toISOString(), sameText: false });
});

test('a first comment by an unlabelled reader is shown at once under the reader name', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(key:string)=>key==='locale'?'fr':null}});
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
  assert.equal(first?.authorship.author.displayLabel,'Vous');
  assert.equal(writes.length,3, 'the comment was still committed exactly once');
});

test('an edit returns the accepted text and pins the next edit to the new hash', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(key:string)=>key==='locale'?'fr':null}});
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
  let editions = 0;
  globalThis.fetch = async (url,init)=>{
    assert.equal(init?.method,'POST');
    const target = String(url);
    const {content} = JSON.parse(String(init.body));
    writes.push(String(init.body));
    if (target.endsWith('/annotations')) return Response.json({hash:'annotation'});
    if (target.endsWith('/threads')) return Response.json({hash:'structure'});
    if (target.includes('/revisions')) {
      editions += 1;
      return Response.json({...content,scope,kind:'comment-revision',hash:'edit-'+editions,
        provenance:{registration:{registeredAt:2000+editions*1000,principal:'reader'}}});
    }
    return Response.json({...content,scope,kind:'comment-revision',hash:'revision',
      link:{sequence:1,previousHash:null},
      provenance:{registration:{registeredAt:1000,principal:'reader'}}});
  };
  const draft = {sectionKey:'root',body:'Start',target:{kind:'artifact' as const,id:'page'},
    reviewAnchor:{kind:'block' as const,context:{version:'edition',theme:'light' as const,width:390,height:844,zoom:1},
      container:{path:'#target',points:[]},elements:[]}};
  const created = await client.create(draft);
  assert.ok(created);
  const edited = await client.edit(created.id,'Edited text');
  assert.equal(edited?.body,'Edited text');
  assert.equal(edited?.authorship.author.displayLabel,'Vous');
  assert.equal(JSON.parse(writes[3]).expected.revisionHash,'revision');
  const again = await client.edit(created.id,'Edited again');
  assert.equal(again?.body,'Edited again');
  assert.equal(JSON.parse(writes[4]).expected.revisionHash,'edit-1');
});

test('two clients sharing retry drafts replay a lost reply and create across a version, never a different text', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
  const win = Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{innerWidth:390,innerHeight:844}});
  t.after(()=>{
    if(storage) Object.defineProperty(globalThis,'localStorage',storage);
    else Reflect.deleteProperty(globalThis,'localStorage');
    if(win) Object.defineProperty(globalThis,'window',win);
    else Reflect.deleteProperty(globalThis,'window');
  });
  const {openReaderComments} = await import('../shell/svelte/src/reader-comments.ts');
  const {encodeAnchor} = await import('@sentropic/design-system-review-core');
  const scope = {tenantId:'tenant',workspaceId:'workspace'};
  const bodyCodec = {format:'text',codecId:'text',specDigest:'digest',extensions:[] as readonly string[]};
  const makeCtx = (releaseId: string) => ({scope,releaseId,principal:'reader',
    resource:{scope,namespace:'artifacts',kind:'artifact',id:'page'},
    attribution:{},bodyCodec,canComment:true,lifecycle:true} as CommentsContext);
  // One retry map, as the Reader holds it across a republication: the first
  // client is the old version, the second is the new one.
  const shared = new Map<string, object>();
  const client1 = openReaderComments('page','edition-1',makeCtx('edition-1'),shared);
  const client2 = openReaderComments('page','edition-2',makeCtx('edition-2'),shared);
  const originalFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const writes: string[] = [];
  // The fake server remembers the body of each idempotency key and answers
  // 409 when it changes, like the real one: replaying changed content
  // under kept ids can never succeed here either.
  const byKey = new Map<string, string>();
  let dropPosts = 0; // the request never reaches the server
  let losePosts = 0; // recorded, then the answer is lost
  let loseComment = false; // the comment post is recorded, then its answer is lost
  let failLists = false;
  const annotationRecords: Record<string, unknown>[] = [{
    kind:'annotation-revision',annotationId:'annotation-1',hash:'annotation-hash',secondary:[],
    visualAnchors:[{anchor:{kind:'ui',resource:{scope,namespace:'artifacts',kind:'artifact',id:'page'},surfaceKey:'root'}}]}];
  const threadRecords: Record<string, unknown>[] = [
    {kind:'thread-structure-revision',threadId:'thread-seed',annotationId:'annotation-1',hash:'structure-hash'}];
  const commentRecords: Record<string, any>[] = [{
    kind:'comment-revision',commentId:'seed-1',threadId:'thread-seed',parentCommentId:null,
    body:{text:'Seed',codec:bodyCodec},hash:'seed-hash',
    provenance:{registration:{principal:'reader',registeredAt:1000}}}];
  globalThis.fetch = async (url,init)=>{
    const target = String(url);
    if (init?.method === 'GET') {
      if (failLists && target.includes('by-resource')) return Response.json({code:'unavailable'},{status:500});
      if (target.includes('/labels')) return Response.json({reader:'Reader One'});
      if (target.includes('/lifecycle')) return Response.json({records:[],nextCursor:null});
      if (target.includes('by-resource'))
        return Response.json({records:[...annotationRecords,...threadRecords],nextCursor:null});
      const threadId = decodeURIComponent(target.match(/\/threads\/([^/]+)\/comments/)?.[1] ?? '');
      const own = commentRecords.filter(record=>record.threadId===threadId);
      return Response.json({records:own,
        states:own.map(()=>({author:'reader',createdAt:1000,editedAt:null})),nextCursor:null});
    }
    assert.equal(init?.method,'POST');
    const body = String(init.body);
    writes.push(body);
    const {content,idempotencyKey} = JSON.parse(body);
    const seen = byKey.get(idempotencyKey);
    if (seen !== undefined && seen !== body)
      return Response.json({code:'conflict'},{status:409});
    if (dropPosts > 0) {
      dropPosts--;
      throw new TypeError('connection lost');
    }
    if (seen === undefined) {
      byKey.set(idempotencyKey, body);
      const kind = target.endsWith('/annotations') ? 'annotation-revision'
        : target.endsWith('/threads') ? 'thread-structure-revision' : 'comment-revision';
      const record = {...content,kind,
        hash: kind === 'annotation-revision' ? 'annotation' : kind === 'thread-structure-revision' ? 'structure' : 'revision',
        provenance:{...content.provenance,registration:{principal:'reader',registeredAt:1000}}};
      if (kind === 'annotation-revision') annotationRecords.push(record);
      else if (kind === 'thread-structure-revision') threadRecords.push(record);
      else commentRecords.push({...record,link:{sequence:1,previousHash:null}});
    }
    if (loseComment && !target.endsWith('/annotations') && !target.endsWith('/threads')) {
      loseComment = false;
      throw new TypeError('connection lost');
    }
    if (losePosts > 0) {
      losePosts--;
      throw new TypeError('connection lost');
    }
    if (target.endsWith('/annotations')) return Response.json({hash:'annotation'});
    if (target.endsWith('/threads')) return Response.json({hash:'structure'});
    return Response.json({...content,scope,kind:'comment-revision',hash:'revision',
      link:{sequence:1,previousHash:null},
      provenance:{registration:{registeredAt:1000,principal:'reader'}}});
  };
  assert.deepEqual((await client1.list()).map((entry)=>entry.body),['Seed']);
  assert.deepEqual((await client2.list()).map((entry)=>entry.body),['Seed']);

  // A reply whose answer is lost on the old version replays its ids on the new one.
  losePosts = 1;
  await assert.rejects(client1.reply('thread-seed','Same reply'),/connection lost/);
  const lostReply = JSON.parse(writes.at(-1)!);
  assert.equal((await client2.reply('thread-seed','Same reply'))?.body,'Same reply');
  assert.equal(JSON.parse(writes.at(-1)!).content.commentId,lostReply.content.commentId,
    'the new version replays the lost reply ids');
  assert.equal(JSON.parse(writes.at(-1)!).idempotencyKey,lostReply.idempotencyKey);
  // The same text sent on purpose after that confirmed success is a new comment.
  assert.equal((await client2.reply('thread-seed','Same reply'))?.body,'Same reply');
  assert.notEqual(JSON.parse(writes.at(-1)!).content.commentId,lostReply.content.commentId,
    'an identical reply after a confirmed success is posted as a new comment');
  // A different text after a lost answer is posted with new ids once the
  // listing can be read: the listing decides first, and while it cannot be
  // read nothing is sent.
  losePosts = 1;
  await assert.rejects(client2.reply('thread-seed','Lost other text'),/connection lost/);
  const lostOther = JSON.parse(writes.at(-1)!);
  failLists = true;
  const beforeFail = writes.length;
  await assert.rejects(client2.reply('thread-seed','Corrected other text'));
  assert.equal(writes.length,beforeFail,'nothing is sent while the listing cannot be read');
  failLists = false;
  const settled = await client2.reply('thread-seed','Corrected other text');
  assert.equal(settled?.body,'Corrected other text',
    'the corrected reply is posted instead of reading as the lost one');
  assert.notEqual(settled?.id,lostOther.content.commentId,
    'the corrected reply takes a new id');
  assert.equal(writes.length,beforeFail+1,'the corrected reply was posted once');

  // A whole-page comment that never reached the server is sent on the new
  // version with fresh ids: its content carries the old version, so the
  // kept ids could only conflict there.
  const whole = (v: string, body: string) => ({sectionKey:encodeAnchor({t:'element',sel:':scope',v}),body,
    target:{kind:'artifact' as const,id:'page'}});
  dropPosts = 1;
  await assert.rejects(client1.create(whole('edition-1','Whole note')),/connection lost/);
  const lostWhole = JSON.parse(writes.at(-1)!);
  assert.equal((await client2.create(whole('edition-2','Whole note')))?.body,'Whole note');
  const wholeRetry = JSON.parse(writes.at(-3)!);
  assert.notEqual(wholeRetry.content.annotationId,lostWhole.content.annotationId,
    'a whole-page note that never landed takes fresh ids on the new version');
  assert.equal((await client2.create(whole('edition-2','Different note')))?.body,'Different note');
  assert.notEqual(JSON.parse(writes.at(-3)!).content.annotationId,wholeRetry.content.annotationId,
    'a different whole-page text after a confirmed send gets fresh ids');

  // A block comment whose annotation was recorded but whose comment never
  // landed takes fresh ids on the new version instead of conflicting.
  const block = (v: string, body: string) => ({sectionKey:encodeAnchor({t:'element',sel:'p:nth-of-type(1)',v}),body,
    target:{kind:'artifact' as const,id:'page'},
    reviewAnchor:{kind:'block' as const,context:{version:v,theme:'light' as const,width:390,height:844,zoom:1},
      container:{path:'#target',points:[]},elements:[]}});
  losePosts = 1;
  await assert.rejects(client1.create(block('edition-1','Block note')),/connection lost/);
  const lostBlock = JSON.parse(writes.at(-1)!);
  assert.equal((await client2.create(block('edition-2','Block note')))?.body,'Block note');
  const blockRetry = JSON.parse(writes.at(-3)!);
  assert.notEqual(blockRetry.content.annotationId,lostBlock.content.annotationId,
    'a block note that never landed takes fresh ids on the new version');
  assert.equal((await client2.create(block('edition-2','Different block')))?.body,'Different block');
  assert.notEqual(JSON.parse(writes.at(-3)!).content.annotationId,blockRetry.content.annotationId,
    'a different block text after a confirmed send gets fresh ids');

  // A recorded comment retried after a frame size change posts nothing
  // again: the listing holds its id, so the resized retry reads as sent.
  const sized = (width: number, height: number) => ({...block('edition-2','Sized note'),
    reviewAnchor:{kind:'block' as const,context:{version:'edition-2',theme:'light' as const,width,height,zoom:1},
      container:{path:'#target',points:[]},elements:[]}});
  loseComment = true;
  await assert.rejects(client2.create(sized(390,844)),/connection lost/);
  const sizedWrites = writes.length;
  assert.equal((await client2.create(sized(1440,900)))?.body,'Sized note');
  assert.equal(writes.length,sizedWrites,'a resized retry of a recorded comment posts nothing again');
});

test('a send that never answers times out and its retry reuses the same ids', async t=>{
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
  // A short timeout keeps the test fast; the reader default stays 20 s.
  const client = openReaderComments('page','edition',ctx,new Map(),25);
  const originalFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const writes: string[] = [];
  let hang = true;
  globalThis.fetch = async (url,init)=>{
    assert.equal(init?.method,'POST');
    assert.ok(init?.signal,'every send carries the timeout signal');
    const body = String(init.body);
    writes.push(body);
    if (hang) return new Promise((_resolve,reject)=>{
      const signal = init!.signal!;
      // AbortSignal.timeout uses an unref'd timer in Node, so keep the loop
      // alive until it fires or Node cancels the test first.
      const keepAlive = setTimeout(()=>{},1000);
      if (signal.aborted) { clearTimeout(keepAlive); reject(signal.reason); }
      else signal.addEventListener('abort',()=>{ clearTimeout(keepAlive); reject(signal.reason); },{once:true});
    });
    const target = String(url);
    const {content} = JSON.parse(body);
    if (target.endsWith('/annotations')) return Response.json({hash:'annotation'});
    if (target.endsWith('/threads')) return Response.json({hash:'structure'});
    return Response.json({...content,scope,kind:'comment-revision',hash:'revision',
      link:{sequence:1,previousHash:null},
      provenance:{registration:{registeredAt:1000,principal:'reader'}}});
  };
  const draft = {sectionKey:'root',body:'Never answered',target:{kind:'artifact' as const,id:'page'},
    reviewAnchor:{kind:'block' as const,context:{version:'edition',theme:'light' as const,width:390,height:844,zoom:1},
      container:{path:'#target',points:[]},elements:[]}};
  let failure: unknown;
  try { await client.create(draft); } catch (cause) { failure = cause; }
  assert.ok(failure !== undefined,'the hanging send ended instead of waiting forever');
  const name = (failure as {name?: unknown})?.name;
  assert.ok(name === 'TimeoutError' || name === 'AbortError',`expected a timeout, got ${String(name)}`);
  hang = false;
  assert.equal((await client.create(draft))?.body,'Never answered');
  assert.equal(writes.length,4,'one timed-out attempt, then the three posts of the retry');
  assert.equal(writes[1],writes[0],'the retry replays the timed-out attempt exactly');
});

test('a corrected reply after a lost answer is posted and both texts are listed', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
  const win = Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{innerWidth:390,innerHeight:844}});
  t.after(()=>{
    if(storage) Object.defineProperty(globalThis,'localStorage',storage);
    else Reflect.deleteProperty(globalThis,'localStorage');
    if(win) Object.defineProperty(globalThis,'window',win);
    else Reflect.deleteProperty(globalThis,'window');
  });
  const {openReaderComments} = await import('../shell/svelte/src/reader-comments.ts');
  const scope = {tenantId:'tenant',workspaceId:'workspace'};
  const bodyCodec = {format:'text',codecId:'text',specDigest:'digest',extensions:[] as readonly string[]};
  const ctx = {scope,releaseId:'edition',principal:'reader',
    resource:{scope,namespace:'artifacts',kind:'artifact',id:'page'},
    attribution:{},bodyCodec,canComment:true,lifecycle:true} as CommentsContext;
  const client = openReaderComments('page','edition',ctx);
  const originalFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const writes: string[] = [];
  let loseComment = false;
  const commentRecords: Record<string, any>[] = [{
    kind:'comment-revision',commentId:'seed-1',threadId:'thread-seed',parentCommentId:null,
    body:{text:'Seed',codec:bodyCodec},hash:'seed-hash',
    provenance:{registration:{principal:'reader',registeredAt:1000}}}];
  globalThis.fetch = async (url,init)=>{
    const target = String(url);
    if (init?.method === 'GET') {
      if (target.includes('/labels')) return Response.json({reader:'Reader One'});
      if (target.includes('/lifecycle')) return Response.json({records:[],nextCursor:null});
      if (target.includes('by-resource')) return Response.json({records:[
        {kind:'annotation-revision',annotationId:'annotation-1',hash:'annotation-hash',secondary:[],
          visualAnchors:[{anchor:{kind:'ui',resource:{scope,namespace:'artifacts',kind:'artifact',id:'page'},surfaceKey:'root'}}]},
        {kind:'thread-structure-revision',threadId:'thread-seed',annotationId:'annotation-1',hash:'structure-hash'}],nextCursor:null});
      const threadId = decodeURIComponent(target.match(/\/threads\/([^/]+)\/comments/)?.[1] ?? '');
      const own = commentRecords.filter(record=>record.threadId===threadId);
      return Response.json({records:own,
        states:own.map(()=>({author:'reader',createdAt:1000,editedAt:null})),nextCursor:null});
    }
    assert.equal(init?.method,'POST');
    const body = String(init.body);
    writes.push(body);
    const {content} = JSON.parse(body);
    const record = {...content,scope,kind:'comment-revision',hash:'revision',
      link:{sequence:1,previousHash:null},
      provenance:{...content.provenance,registration:{principal:'reader',registeredAt:1000}}};
    commentRecords.push(record);
    if (loseComment) {
      loseComment = false;
      throw new TypeError('connection lost');
    }
    return Response.json(record);
  };
  assert.deepEqual((await client.list()).map((entry)=>entry.body),['Seed']);
  loseComment = true;
  await assert.rejects(client.reply('thread-seed','Lost original'),/connection lost/);
  const lostId = JSON.parse(writes[0]).content.commentId;
  const settled = await client.reply('thread-seed','Corrected reply');
  assert.equal(settled?.body,'Corrected reply','the corrected text was posted, not read as the lost one');
  assert.notEqual(settled?.id,lostId,'the corrected reply takes a new id');
  assert.equal(writes.length,2,'one lost post and one corrected post');
  const bodies = (await client.list()).map((entry)=>entry.body);
  assert.equal(bodies.filter((text)=>text==='Lost original').length,1,'the lost text is still listed once');
  assert.equal(bodies.filter((text)=>text==='Corrected reply').length,1,'the corrected text is listed once too');
  assert.equal(bodies.filter((text)=>text==='Seed').length,1);
});
