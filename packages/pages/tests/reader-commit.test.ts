import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommentsContext } from '../shell/svelte/src/reader-comments.ts';

test('a confirmed comment is usable without rereading the page and a retry uses the same writes', async t=>{
  const storage = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
  t.after(()=>{
    if(storage) Object.defineProperty(globalThis,'localStorage',storage);
    else Reflect.deleteProperty(globalThis,'localStorage');
  });
  const {openReaderComments} = await import('../shell/svelte/src/reader-comments.ts');
  const scope = {tenantId:'tenant',workspaceId:'workspace'};
  const ctx = {scope,releaseId:'edition',principal:'reader',resource:{scope,kind:'page',id:'page',namespace:'pages'},
    attribution:{},bodyCodec:{},canComment:true,lifecycle:true} as CommentsContext;
  const client = openReaderComments('page','edition',ctx);
  const originalFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const writes: string[] = [];
  let interrupted = true;
  globalThis.fetch = async (url,init)=>{
    assert.equal(init?.method,'POST');
    const body = String(init.body);
    const {content} = JSON.parse(body);
    writes.push(body);
    if (String(url).endsWith('/annotations')) return Response.json({hash:'annotation'});
    if (String(url).endsWith('/threads')) return Response.json({hash:'structure'});
    if (interrupted) {
      interrupted=false;
      throw new TypeError('connection lost');
    }
    return Response.json({...content,scope,kind:'comment-revision',hash:'revision',
      provenance:{registration:{registeredAt:1000,principal:'reader'}}});
  };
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
  globalThis.fetch = async () => Response.json({hash:'old server'});
  assert.equal(await client.reply(row!.threadId,'Missing receipt'),undefined);
});
