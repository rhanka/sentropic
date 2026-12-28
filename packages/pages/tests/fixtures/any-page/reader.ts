import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright-core';
import { createAnnotationRevision, createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { ATTRIBUTION, BODY_CODEC, pageResource, validateD1Creation } from '../../../server/comments/validate-d12.ts';
import { COMMENTS_CAPACITY } from '../../../server/comments/comments.ts';
import { readerAgentInsertion, rawCsp } from '../../../server/router.ts';
import { createShell } from '../../../shell/svelte/host.ts';

const pageId = 'b0000000-0000-4000-8000-000000000001';
const site = 'https://reader.example.test';
export const raw = 'https://' + pageId + '.reader.example.test';
const shell = createShell(site, 'reader.example.test', 'v0');

// Local copy of the published response. The two scripts execute before any
// author script or meta policy. The HTTP sandbox and the meta both stay intact.
function publish(html: string, first: boolean) {
  const bytes = Buffer.from(html);
  const insertion = readerAgentInsertion(bytes);
  if (first) {
    const offset = html.indexOf('<head>') + '<head>'.length;
    if (offset < '<head>'.length) throw new Error('Fixture needs an explicit head');
    return html.slice(0, offset) + insertion.bytes.toString().replaceAll(' defer', '') + html.slice(offset);
  }
  return Buffer.concat([bytes.subarray(0, insertion.offset), insertion.bytes, bytes.subarray(insertion.offset)]);
}

export async function serveReader(page: Page, name: string, first = ['focus','strict','intercept'].includes(name)) {
  const [html,agent,selection] = await Promise.all([
    readFile(new URL(name + '.html', import.meta.url), 'utf8'),
    readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent'))),
    readFile(new URL('../../../dist/selection.js', import.meta.url), 'utf8'),
  ]);
  const ctx = { scope:{tenantId:'t1',workspaceId:'w1'}, pageId, releaseId:pageId };
  const annotations: ReturnType<typeof createAnnotationRevision>[] = [];
  const threads: ReturnType<typeof createThreadStructureRevision>[] = [];
  const comments: ReturnType<typeof createCommentRevision>[] = [];
  const reader = {
    readAnnotationHead:(key:string) => annotations.find(a=>a.annotationId===key) ?? null,
    readThreadHead:(key:string) => threads.find(a=>a.threadId===key) ?? null,
  };
  const writes: string[] = [];
  let document = publish(html,first);
  await page.route('**/*', async route => {
    const request = route.request();
    const {origin,pathname:path} = new URL(request.url());
    if (origin === raw) {
      if (path === '/_reader/bridge') return route.fulfill({contentType:'text/html', body:`<script>
        parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}')
        onmessage = () => parent.postMessage({type:'reader-active'}, '${site}')</script>`});
      if (path === '/_reader/agent.js') return route.fulfill({ contentType:'text/javascript', body:agent });
      if (path === '/_reader/selection.js') return route.fulfill({
        contentType:'text/javascript', body:`((pagesParentOrigin)=>{${selection}\n})('${site}');`,
      });
      if (path === '/index.html') return route.fulfill({ contentType:'text/html; charset=utf-8', body:document,
        headers:{'Content-Security-Policy':rawCsp(site)} });
      return route.abort();
    }
    if (origin !== site) return route.abort();
    if (path === '/auth/me') return route.fulfill({json:{displayName:'Reader',approved:true}});
    if (path === '/reader-gate') return route.fulfill({json:{
      releaseId:ctx.releaseId, targetOrigin:raw, consentRequired:false, commentsEnabled:true,
    }});
    if (path === '/reader-activation') return route.fulfill({json:{targetOrigin:raw}});
    if (path.startsWith('/api/comments/' + pageId + '/')) {
      if (request.method() === 'POST') {
        writes.push(path);
        const {content,scope} = request.postDataJSON();
        const kind = path.endsWith('/annotations') ? 'annotation' : path.endsWith('/threads') ? 'thread' : 'comment';
        await validateD1Creation(kind,content,ctx,undefined,reader);
        const input = {...content,scope,provenance:{...content.provenance,
          registration:{principal:'reader',registeredAt:Date.now()}}};
        const record = kind === 'annotation' ? createAnnotationRevision(null,input,COMMENTS_CAPACITY)
          : kind === 'thread' ? createThreadStructureRevision(null,input,COMMENTS_CAPACITY)
          : createCommentRevision(null,input,COMMENTS_CAPACITY);
        if (record.kind === 'annotation-revision') annotations.push(record);
        if (record.kind === 'thread-structure-revision') threads.push(record);
        if (record.kind === 'comment-revision') comments.push(record);
        return route.fulfill({json:record});
      }
      if (path.endsWith('/context')) return route.fulfill({json:{
        ...ctx, principal:'reader', canComment:true, lifecycle:true, bodyCodec:BODY_CODEC,
        attribution:ATTRIBUTION, resource:pageResource(ctx),
      }});
      if (path.endsWith('/labels')) return route.fulfill({json:{reader:'Reader'}});
      const records = path.endsWith('/threads/by-resource') ? [...annotations,...threads]
        : comments.filter(c=>path.endsWith('/'+c.threadId+'/comments'));
      return route.fulfill({json:{records,nextCursor:null}});
    }
    const response = await shell.render(path,pageId);
    return response ? route.fulfill({body:Buffer.from(await response.arrayBuffer()),
      headers:Object.fromEntries(response.headers)}) : route.abort();
  });
  await page.goto(site + '/p/' + pageId);
  return {writes,annotations,comments,ctx,replace() {
    ctx.releaseId = 'b0000000-0000-4000-8000-000000000002';
    document = publish('<h2>Revised</h2>',false);
  }};
}
