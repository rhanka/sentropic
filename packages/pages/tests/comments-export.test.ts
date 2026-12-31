import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { checkReaderDownloads } from './fixtures/reader-downloads.ts';
import { request } from 'node:http';
import { test } from 'node:test';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { encodeAnchor } from '@sentropic/design-system-review-core';
import pg from 'pg';
import { userKeyFor } from '../server/adapters/s3.ts';
import type { ListingPage } from '../server/comments/assemble.ts';
import { ARTIFACT_COMMENTS_MAX_CHARS, boundArtifactComments, type ArtifactCommentRow } from '../server/comments/comments.ts';
import { commentsJson, commentsMarkdown, type CommentsExport } from '../server/comments/export.ts';
import { createReadBudget } from '../server/comments/read-budget.ts';
import { commentPages } from '../server/comments/read.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { AI_APPROVED_NEW_TEXT_ATTRIBUTION, AI_APPROVED_SAME_TEXT_ATTRIBUTION, AI_ATTRIBUTION,
  PAGE_ATTRIBUTION } from '../core/src/review/origin.ts';
import { publishAndRead, readPublishedPage, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const at = Date.UTC(2026, 11, 23, 14, 5);
const version = randomUUID();
const row = (n: number, extra: Partial<ArtifactCommentRow> = {}): ArtifactCommentRow => ({
  commentId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, threadId: 'aaaaaaaa-0000-4000-8000-000000000001',
  anchor: encodeAnchor({ t: 'element', sel: 'h1:nth-of-type(1)', aid: 'heading', v: version }), threadReleaseId: version,
  principal: 'secret-principal', isOwner: false, attribution: PAGE_ATTRIBUTION, createdAt: at + n * 60_000, editedAt: null,
  archived: false, body: `text ${n}`, ...extra });
const input = (rows: ArtifactCommentRow[], extra: Partial<CommentsExport> = {}): CommentsExport => ({
  page: { id: randomUUID(), title: 'Page', url: 'https://pages.example/p/x', currentVersion: version }, versions: new Map([[version, '2026-12-20T10:00:00.000Z']]),
  names: new Map([['secret-principal', 'Ada']]), rows, truncated: false, exportedAt: '2026-12-23T15:00:00.000Z', ...extra });

// The block rule of CommonMark: a fence is closed only by a line of at least as many backticks and nothing else.
function outsideBlocks(markdown: string) {
  const outside: string[] = [];
  const blocks: string[] = [];
  let fence = 0;
  for (const line of markdown.split('\n')) {
    const run = /^ {0,3}(`{3,})(.*)$/.exec(line);
    if (!fence && run && !run[2].includes('`')) { fence = run[1].length; blocks.push(''); }
    else if (fence && run && run[1].length >= fence && !run[2].trim()) fence = 0;
    else if (fence) blocks[blocks.length - 1] += line + '\n';
    else outside.push(line);
  }
  assert.equal(fence, 0, 'every block is closed');
  return { outside: outside.join('\n'), blocks };
}

const hostile = [
  '```\n# Injected title\n<script>alert(1)</script>\n```', '`````', '~~~\nout\n~~~', '</script><img src=x onerror=alert(1)>',
  '"}],"truncated":true,"x":"', '| a | b |\n|---|---|', '\u202Egnp.exe', 'line\u2028sep\u0000\u0007', '---\ntitle: x\n---',
  '[link](javascript:alert(1))', '\ud800 lone', 'a\r\n```\r\nb', '    ```', '\u{e0049}\u{e0067}\u{e006e}hidden',
];

test('hostile names, quotes and texts neither break the JSON file nor lose a character', () => {
  for (const text of hostile) {
    const file = commentsJson(input([row(1, { body: text })], { names: new Map([['secret-principal', text]]),
      page: { ...input([]).page, title: text } }));
    const parsed = JSON.parse(file);
    assert.equal(parsed.threads[0].comments[0].text, text);
    assert.equal(parsed.threads[0].comments[0].author, text);
    assert.equal(parsed.truncated, false);
    assert.equal(parsed.threads.length, 1);
    // Nothing a browser or a terminal could act on, even pasted in a page.
    assert.doesNotMatch(file, /[<>&\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]|[\u{e0000}-\u{e007f}]/u);
  }
});

test('hostile names, quotes and texts stay inside their block or their line in the Markdown file', () => {
  const plain = outsideBlocks(commentsMarkdown(input([row(1), row(2)]))).outside;
  for (const text of hostile) {
    const quoted = encodeAnchor({ t: 'text', q: { exact: text.replace(/\p{Surrogate}/gu, '\ufffd'), prefix: '', suffix: '' }, v: version });
    const { outside, blocks } = outsideBlocks(commentsMarkdown(input([row(1, { body: text }), row(2)])));
    assert.equal(outside, plain, JSON.stringify(text));
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1], 'text 2\n');
    const withQuote = outsideBlocks(commentsMarkdown(input([row(1, { anchor: quoted }), row(2, { anchor: quoted })])));
    assert.equal(withQuote.blocks.length, 3);
    assert.doesNotMatch(withQuote.outside, /Injected|script/);
    const named = commentsMarkdown(input([row(1)], { names: new Map([['secret-principal', text]]), page: { ...input([]).page, title: text } }));
    const headings = outsideBlocks(named).outside.split('\n').filter((line) => /^\s{0,3}(#|\||<|---|```|~~~)/.test(line));
    assert.equal(headings.length, 3, named);
    for (const line of headings) assert.doesNotMatch(line.replace(/\\[!-/:-@[-`{-~]/g, ''), /[<>`[\]|*_~]/);
  }
});

test('identifiers and selectors can be copied from the Markdown file as they are', () => {
  // The code span of CommonMark: closed by a run of as many backticks, then one space less on both sides.
  const span = (line: string) => {
    const [, fence, inside, end] = /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)(.*)$/.exec(line)!;
    assert.ok(fence);
    return { value: /^ .* $/.test(inside) && inside.trim() ? inside.slice(1, -1) : inside, end };
  };
  const place = (anchor: string) => {
    const lines = commentsMarkdown(input([row(1, { anchor })])).split('\n');
    assert.ok(lines.includes('- Identifiant : `aaaaaaaa-0000-4000-8000-000000000001`'));
    assert.ok(lines.some((line) => line.startsWith(`- Version de la page : \`${version}\`, publiée`)));
    const found = lines.filter((line) => line.startsWith('- Endroit : '));
    assert.equal(found.length, 1);
    return span(found[0]);
  };
  for (const selector of ['p:nth-of-type(1)', 'main > section:nth-of-type(2) > p', 'a[title="a`b"]', 'a[title="```"]']) {
    assert.deepEqual(place(encodeAnchor({ t: 'element', sel: selector, v: version })), { value: selector, end: '' });
  }
  // A place that is not an anchor of the page is still one line of code, whatever it holds.
  for (const key of ['`', '``x', 'x`', ' x ', '`a` <b>``', ...hostile.filter((text) => !/[\r\n\u2028\u202e\u0000\ud800]|[\u{e0000}-\u{e007f}]/u.test(text))]) {
    assert.deepEqual(place(key), { value: key, end: '' }, key);
  }
});

test('the files name the state, the version, the place and the edit, and never the account', () => {
  const rows = [row(3, { threadId: 'bbbbbbbb-0000-4000-8000-000000000002', archived: true, threadReleaseId: randomUUID(),
    anchor: encodeAnchor({ t: 'text', q: { exact: 'the quoted words', prefix: '', suffix: '' }, v: version }) }),
  row(2, { principal: 'other-principal', attribution: AI_ATTRIBUTION }), row(1, { editedAt: at + 3_600_000 })];
  const json = commentsJson(input(rows, { truncated: true }));
  const { threads, truncated, counts } = JSON.parse(json);
  assert.deepEqual([truncated, counts], [true, { threads: 2, comments: 3 }]);
  assert.deepEqual(threads.map(({ state, anchor, version: { current, publishedAt } }: Record<string, any>) => [state, anchor, current, publishedAt]), [
    ['open', { kind: 'element', selector: 'h1:nth-of-type(1)', name: 'heading' }, true, '2026-12-20T10:00:00.000Z'],
    ['closed', { kind: 'text', quote: 'the quoted words', before: '', after: '' }, false, null]]);
  assert.deepEqual(threads[0].comments.map(({ author, text, editedAt, writtenByAgent }: Record<string, unknown>) => [author, text, editedAt, writtenByAgent]),
    [['Ada', 'text 1', '2026-12-23T15:05:00.000Z', false], ['Membre', 'text 2', null, true]]);
  const markdown = commentsMarkdown(input(rows, { truncated: true }));
  for (const expected of ['## Fil 1 (ouvert)', '## Fil 2 (fermé)', 'version actuelle', 'ancienne version', 'the quoted words',
    '### Ada, 2026-12-23 14:06 UTC, modifié le 2026-12-23 15:05 UTC', '(écrit par une IA, pas encore validé)', 'Fichier incomplet']) assert.ok(markdown.includes(expected), expected);
  for (const file of [json, markdown]) assert.doesNotMatch(file, /principal/);
});

test('the files word each origin and carry origin and approval as JSON fields', () => {
  const approvedAt = at + 7_200_000;
  const rows = [row(1), row(2, { attribution: AI_ATTRIBUTION }),
    row(3, { attribution: AI_APPROVED_SAME_TEXT_ATTRIBUTION, editedAt: approvedAt }),
    row(4, { attribution: AI_APPROVED_NEW_TEXT_ATTRIBUTION, editedAt: approvedAt }),
    row(5, { attribution: { variant: 'ai', assertionClass: 'human-approved', evidence: 'bogus' } })];
  const parsed = JSON.parse(commentsJson(input(rows)));
  const comments = parsed.threads[0].comments;
  assert.deepEqual(comments.map(({ origin }: Record<string, unknown>) => origin),
    ['page', 'ai', 'ai_approved', 'ai_approved', 'unknown']);
  assert.deepEqual(comments.map(({ writtenByAgent }: Record<string, unknown>) => writtenByAgent),
    [false, true, true, true, true]);
  assert.deepEqual(comments.map(({ approval }: Record<string, unknown>) => approval), [null, null,
    { by: 'Ada', at: '2026-12-23T16:05:00.000Z', sameText: true },
    { by: 'Ada', at: '2026-12-23T16:05:00.000Z', sameText: false }, null]);
  assert.equal(parsed.format, 'sentropic-pages-comments/v1');
  const markdown = commentsMarkdown(input(rows));
  assert.equal(markdown.includes('(écrit sur la page)'), false, 'nothing for a person');
  for (const expected of ['Sans mention, un commentaire a été écrit sur la page', '(écrit par une IA, pas encore validé)',
    '(écrit par une IA, validé par Ada le 2026-12-23 16:05 UTC)',
    '(écrit par une IA, modifié et validé par Ada le 2026-12-23 16:05 UTC)', '(origine inconnue)'])
    assert.ok(markdown.includes(expected), expected);
  assert.equal(markdown.match(/modifié le/g)?.length ?? 0, 0, 'an approved heading carries its date once');
});

test('reading keeps the newest comments within the row and text bounds, one listing page at a time', async () => {
  const big = Array.from({ length: 1200 }, (_, n) => row(n + 1, { body: 'x'.repeat(8192) }));
  const bounded = boundArtifactComments([...big]);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.rows.length, ARTIFACT_COMMENTS_MAX_CHARS / 8192);
  assert.equal(bounded.rows.at(-1)!.commentId, big.at(-1)!.commentId);

  // 20 threads of 5 listing pages: at most one page a thread, and one batch, is ever held by the reader.
  const ctx = { scope: { tenantId: 't', workspaceId: 'w' }, pageId: randomUUID(), releaseId: version };
  const own = { scope: ctx.scope, namespace: 'artifacts', kind: 'artifact', id: ctx.pageId };
  let calls = 0;
  let running = 0;
  let peak = 0;
  const read = async (list: { kind: string; threadId?: string }, cursor: string | null): Promise<ListingPage> => {
    calls += 1; running += 1; peak = Math.max(peak, running);
    await new Promise((resolve) => setImmediate(resolve));
    running -= 1;
    const n = Number(cursor ?? 0);
    if (list.kind === 'by-resource') return { nextCursor: n < 19 ? String(n + 1) : null, states: [{}, { archived: n === 3 }], records: [
      { kind: 'annotation-revision', annotationId: `a${n}`, secondary: [], visualAnchors: [{ anchor: { kind: 'ui', surfaceKey: `k${n}`, renderVersion: version, resource: own } }] },
      { kind: 'thread-structure-revision', threadId: `t${n}`, annotationId: `a${n}` }] as never };
    return { nextCursor: n < 4 ? String(n + 1) : null, records: [{ kind: 'comment-revision', commentId: `${list.threadId}-${n}` }] as never };
  };
  const seen: string[] = [];
  for await (const { thread, page } of commentPages(read as never, ctx)) {
    seen.push((page.records[0] as unknown as { commentId: string }).commentId);
    assert.equal(thread.closed, thread.threadId === 't3');
  }
  assert.equal(seen.length, 100);
  assert.deepEqual([calls, peak], [20 + 100, 3]);
});

test('a listing that never ends stops at the deadline, and its place is free', async () => {
  const ctx = { scope: { tenantId: 't', workspaceId: 'w' }, pageId: randomUUID(), releaseId: version };
  const own = { scope: ctx.scope, namespace: 'artifacts', kind: 'artifact', id: ctx.pageId };
  for (const endless of ['by-resource', 'by-thread']) {
    let calls = 0;
    const read = async (list: { kind: string }): Promise<ListingPage> => {
      if ((calls += 1) > 1_000_000) throw new Error('never stopped');
      await turn();
      return { nextCursor: list.kind === endless ? String(calls) : null, records: list.kind === 'by-thread' ? [] : [
        { kind: 'annotation-revision', annotationId: 'a', secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: own, surfaceKey: 'key', renderVersion: version } }] },
        { kind: 'thread-structure-revision', threadId: 't', annotationId: 'a' }] as never };
    };
    const readAll = createReadBudget(150);
    const whole = () => readAll('reader', undefined, async (signal) => {
      for await (const _ of commentPages(read as never, ctx, signal)) { /* nothing is kept */ }
    });
    await assert.rejects(whole(), { code: 'timeout' }, endless);
    const stopped = calls;
    assert.ok(stopped > 10, 'the listing went on');
    await delay(50);
    assert.ok(calls <= stopped + 1, 'nothing is read after the deadline');
    await assert.rejects(whole(), { code: 'timeout' }, 'the place was free again');
  }
});

test('two readings at once, one for a caller; the place is free when the reading itself has ended', async () => {
  const readAll = createReadBudget(300);
  const ends: (() => void)[] = [];
  const slow = () => new Promise<string>((resolve) => { ends.push(() => resolve('late')); });
  const gone = new AbortController();
  const first = readAll('a', gone.signal, slow);
  await assert.rejects(readAll('a', undefined, async () => 'second place'), { code: 'busy' });
  const second = readAll('b', undefined, slow);
  await assert.rejects(readAll('c', undefined, async () => 'third'), { code: 'busy' });
  // Both callers have their answer, and their readings still run.
  gone.abort();
  await assert.rejects(first, { code: 'gone' });
  await assert.rejects(second, { code: 'timeout' });
  for (const caller of ['a', 'c']) await assert.rejects(readAll(caller, undefined, async () => 'too many'), { code: 'busy' }, caller);
  ends[0]();
  await turn();
  assert.equal(await readAll('c', undefined, async () => 'done'), 'done');
  await assert.rejects(readAll('b', undefined, async () => 'still running'), { code: 'busy' });
  ends[1]();
  await turn();
  assert.deepEqual(await Promise.all([readAll('b', undefined, async () => 1), readAll('c', undefined, async () => 2)]), [1, 2]);
  await assert.rejects(readAll('d', undefined, async () => { throw new Error('store'); }), /store/);
  assert.equal(await readAll('d', undefined, async () => 'done'), 'done');
});

test('a download and the MCP list share the places, and a client who leaves frees its own',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 120_000 }, async (t) => {
    const { call, sign, idp, port } = await startReaderStack(t, 'pages_comment_budget');
    const owner = await sign('owner', 'Ada Owner');
    const { artifactId } = await publishAndRead(call, owner, testHtml,
      testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>'));
    const mine = await commentsClient(call, owner, artifactId);
    await mine.create('one comment');
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:read', client_id: 'h2a' });
    const list = async () => JSON.parse((await call('/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_comments_list', arguments: { artifactId } } }) })).body).result;

    // The first download waits for the title of the page, a query only a download makes. The server runs in this process.
    const query = pg.Pool.prototype.query as unknown as (...args: unknown[]) => unknown;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => { asked = resolve; });
    // Asked again after the title, for the names of the authors.
    let people = 0;
    t.mock.method(pg.Pool.prototype, 'query', function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === 'string' && args[0].includes('display_name AS "displayName"')) people += 1;
      if (typeof args[0] !== 'string' || !args[0].includes('i.display_title, c.release_id')) return query.apply(this, args);
      asked();
      return held.then(() => query.apply(this, args));
    });
    try {
      const download = request({ hostname: '127.0.0.1', port, path: `/api/comments/${artifactId}/export?format=json`, agent: false,
        headers: { Host: new URL(site).host, Cookie: owner, Origin: site, 'Sec-Fetch-Site': 'same-origin' } });
      download.on('error', () => undefined);
      download.end();
      await reached;
      const busy = await mine.get('/export?format=json');
      assert.deepEqual([busy.status, JSON.parse(busy.body).code], [429, 'export_busy']);
      const listed = await list();
      assert.deepEqual([listed.isError, listed.structuredContent.code], [true, 'comments_busy']);
      download.destroy();
      await delay(300);
      assert.equal((await mine.get('/export?format=json')).status, 429, 'the reading of the client who left still runs');
      people = 0;
      answer();
      await delay(300);
      assert.equal(people, 0, 'nothing else is read for a client who left');
      let next = 429;
      for (let attempt = 0; attempt < 20 && next === 429; attempt += 1) {
        await delay(100);
        next = (await mine.get('/export?format=json')).status;
      }
      assert.equal(next, 200, 'the place of the client who left is free');
      assert.ok(people > 0);
    } finally { answer(); }
    assert.equal((await list()).isError, false);
  });

test('a reader downloads the comments of a page, and only a reader',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, sign, idp, port } = await startReaderStack(t, 'pages_comment_export');
    const html = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
    const owner = await sign('owner', 'Ada Owner');
    const { artifactId, releaseId, post } = await publishAndRead(call, owner, testHtml, html);
    const guestCookie = await sign('guest');
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'viewer' })).status, 204);
    const mine = await commentsClient(call, owner, artifactId);
    const first = await mine.create('before the edit');
    assert.equal((await mine.edit(first, 'after the edit')).status, 200);
    const gone = await mine.reply(first, 'deleted words');
    assert.equal((await mine.remove(gone)).status, 200);
    const closed = await mine.create('in a closed thread');
    assert.equal((await mine.thread(closed.threadId, 'archive')).status, 200);

    const guest = await commentsClient(call, guestCookie, artifactId);
    assert.equal((await guest.get('/export?format=json')).status, 403, 'no download before the reader agreed to read the page');
    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml: html });
    const json = await guest.get('/export?format=json');
    assert.equal(json.status, 200, json.body);
    assert.match(String(json.headers['content-type']), /^application\/json/);
    assert.equal(json.headers['content-disposition'], `attachment; filename="commentaires-${artifactId}.json"`);
    assert.equal(json.headers['cache-control'], 'no-store');
    const file = JSON.parse(json.body);
    assert.deepEqual(file.page, { id: artifactId, title: 'Pages smoke', url: `${site}/p/${artifactId}`, currentVersion: releaseId });
    assert.deepEqual(file.threads.map(({ state, version: v, comments }: Record<string, any>) =>
      [state, v.id, v.current, !!v.publishedAt, comments.map(({ text, author, origin, editedAt }: Record<string, unknown>) => [text, author, origin, !!editedAt])]), [
      ['open', releaseId, true, true, [['after the edit', 'Ada Owner', 'page', true]]],
      ['closed', releaseId, true, true, [['in a closed thread', 'Ada Owner', 'page', false]]]]);
    const markdown = await guest.get('/export?format=markdown');
    assert.equal(markdown.status, 200);
    assert.match(String(markdown.headers['content-type']), /^text\/markdown/);
    for (const { body } of [json, markdown]) {
      assert.doesNotMatch(body, /@example\.test|deleted words|before the edit/);
      assert.ok(!body.includes(userKeyFor(idp.issuer, 'owner')));
    }

    for (const query of ['', '?format=html', '?format=json&x=1']) assert.equal((await guest.get('/export' + query)).status, 400);
    assert.equal((await (await commentsClient(call, '', artifactId)).get('/export?format=json')).status, 401);
    assert.equal((await (await commentsClient(call, await sign('outsider'), artifactId)).get('/export?format=json')).status, 404);
    const many = await Promise.all(Array.from({ length: 6 }, () => guest.get('/export?format=json')));
    assert.ok(many.some(({ status }) => status === 200));
    assert.ok(many.every(({ status }) => status === 200 || status === 429), many.map(({ status }) => status).join());
    assert.equal((await guest.get('/export?format=json')).status, 200, 'a finished download frees its place');

    const page = await openPagesBrowser(t, port, guestCookie, { width: 1440, height: 900 }, 'fr');
    await page.goto(`${site}/p/${artifactId}`);
    await checkReaderDownloads(page, artifactId);

    const [{ grantId }] = JSON.parse((await call(`/api/artifacts_list_access?pageId=${artifactId}`, { headers: { Cookie: owner } })).body) as { grantId: string }[];
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, revoke: grantId })).status, 204);
    assert.equal((await guest.get('/export?format=json')).status, 404);
  });
