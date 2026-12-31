import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright-core';
import { createAnnotationRevision, createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { ATTRIBUTION, BODY_CODEC, pageResource, validateD1Creation } from '../../../server/comments/validate-d12.ts';
import { COMMENTS_CAPACITY } from '../../../server/comments/comments.ts';
import { artifactId as pageId, origin as raw, rawFixture, site } from '../counting-store.ts';
import { createShell } from '../../../shell/svelte/host.ts';

export { raw, site };
const shell = createShell(site, new URL(site).host, 'v0');

function publication(html: string) {
  return rawFixture([{path:'index.html',mimeType:'text/html',bytes:Buffer.from(html)}]);
}

export async function serveReader(page: Page, name: string, options: {
  html?: string; failAgent?: boolean; stallFirst?: 'agent' | 'selection'; resume?: Promise<void>;
} = {}) {
  let published = publication(options.html ?? await readFile(new URL(name + '.html', import.meta.url), 'utf8'));
  let stalled = false;
  const ctx = { scope:{tenantId:'t1',workspaceId:'w1'}, pageId, releaseId:pageId, principal:'reader' };
  const annotations: ReturnType<typeof createAnnotationRevision>[] = [];
  const threads: ReturnType<typeof createThreadStructureRevision>[] = [];
  const comments: ReturnType<typeof createCommentRevision>[] = [];
  const reader = {
    readAnnotationHead:(key:string) => annotations.find(a=>a.annotationId===key) ?? null,
    readThreadHead:(key:string) => threads.find(a=>a.threadId===key) ?? null,
  };
  const writes: string[] = [];
  await page.route('**/*', async route => {
    const request = route.request();
    const {origin,pathname:path} = new URL(request.url());
    if (origin === raw) {
      // rawFixture supplies the test reader's grant. Keep the router's bytes,
      // script order and response headers intact, including on reload.
      if (path === '/_reader/activate') return route.fulfill({status:204});
      if (options.failAgent && path === '/_reader/agent.js') return route.abort();
      if (!stalled && options.stallFirst && path === '/_reader/' + options.stallFirst + '.js') {
        stalled = true;
        if (!options.resume) return;
        await options.resume;
      }
      const response = await published.get(path);
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
        body:Buffer.from(await response.arrayBuffer())});
    }
    if (origin !== site) return route.abort();
    if (path === '/auth/me') return route.fulfill({json:{displayName:'Reader',approved:true}});
    if (path === '/reader-gate') return route.fulfill({json:{
      principal:ctx.principal, releaseId:ctx.releaseId, targetOrigin:raw, consentRequired:false, commentsEnabled:true,
    }});
    if (path === '/reader-activation') return route.fulfill({json:{
      targetOrigin:raw,flowId:request.postDataJSON().nonce,ticketId:'test',
    }});
    if (path.startsWith('/api/comments/' + pageId + '/')) {
      if (request.method() === 'POST') {
        writes.push(path);
        const {content,scope} = request.postDataJSON();
        const kind = path.endsWith('/annotations') ? 'annotation' : path.endsWith('/threads') ? 'thread' : 'comment';
        await validateD1Creation(kind,content,ctx,undefined,reader);
        const input = {...content,scope,provenance:{...content.provenance,
          registration:{principal:ctx.principal,registeredAt:Date.now()}}};
        const record = kind === 'annotation' ? createAnnotationRevision(null,input,COMMENTS_CAPACITY)
          : kind === 'thread' ? createThreadStructureRevision(null,input,COMMENTS_CAPACITY)
          : createCommentRevision(null,input,COMMENTS_CAPACITY);
        if (record.kind === 'annotation-revision') annotations.push(record);
        else if (record.kind === 'thread-structure-revision') threads.push(record);
        else if (record.kind === 'comment-revision') {
          // An edit is a new revision of the same comment, not a second one.
          const at = comments.findIndex(c=>c.commentId===record.commentId);
          if (at >= 0) comments[at] = record; else comments.push(record);
        }
        return route.fulfill({json:record});
      }
      if (path.endsWith('/context')) return route.fulfill({json:{
        ...ctx, canComment:true, lifecycle:true, bodyCodec:BODY_CODEC,
        attribution:ATTRIBUTION, resource:pageResource(ctx),
      }});
      if (path.endsWith('/labels')) return route.fulfill({json:{reader:'Reader',[ctx.principal]:'Reader'}});
      const records = path.endsWith('/threads/by-resource') ? [...annotations,...threads]
        : comments.filter(c=>path.endsWith('/'+c.threadId+'/comments'));
      return route.fulfill({json:{records,nextCursor:null}});
    }
    const response = await shell.render(path,pageId);
    return response ? route.fulfill({body:Buffer.from(await response.arrayBuffer()),
      headers:Object.fromEntries(response.headers)}) : route.abort();
  });
  await page.goto(site + '/p/' + pageId, {waitUntil: options.stallFirst ? 'domcontentloaded' : 'load'});
  return {writes,annotations,comments,ctx,replace(html = '<h2>Revised</h2>') {
    ctx.releaseId = 'b0000000-0000-4000-8000-000000000002';
    published = publication(html);
  }};
}
