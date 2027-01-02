import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createCommentAdmission, commentCreateRate } from '../server/comments/artifact-create.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const mcp = '/api/v1/mcp/apps/pages';
const html = '<!doctype html><title>MCP comments</title><h1>Review</h1><p>Before the target.</p>' +
  '<h2 id="part.intro">One <em>important</em> section</h2><p id="duplicate">Same</p><p id="duplicate">Same</p>' +
  '<h3 id="hidden" hidden>Invisible heading</h3>';
const withReader = (source: string) => source.replace('<title>', '<script src="/_reader/agent.js"></script>' +
  '<script src="/_reader/selection.js"></script><title>');

test('an owner creates AI comments via MCP and the reader places verified and declared pins',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, port, sign, idp } = await startReaderStack(t, 'pages_mcp_comment_create');
    const owner = await sign('owner', 'Ada Owner');
    const guest = await sign('guest');
    const { artifactId, releaseId, post } = await publishAndRead(call, owner, html, withReader(html));
    const activeHtml = html + '<style>#part\\.intro {display:none}</style>';
    const active = await publishAndRead(call, owner, activeHtml, withReader(activeHtml));
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
    await readPublishedPage(call, guest, artifactId, { grantConsent: true, expectedHtml: withReader(html) });

    async function agent(sub: string, scope = 'pages:artifacts:read pages:artifacts:write') {
      const token = await idp.accessToken({ sub, aud: site + mcp, scope, client_id: 'pages-mcp' });
      return async (name: string, args: object = {}, language = 'en') => {
        const response = await call(mcp, { method: 'POST', timeoutMs: 30_000,
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Accept-Language': language },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name === 'tools/list' ? name : 'tools/call',
            ...(name === 'tools/list' ? {} : { params: { name: 'artifacts_comments_' + name, arguments: { artifactId, ...args } } }),
          }) });
        if (response.status !== 200) return { status: response.status };
        const rpc = JSON.parse(response.body);
        assert.ok(rpc.result, response.body);
        return rpc.result;
      };
    }
    const mine = await agent('owner');
    const reader = await agent('owner', 'pages:artifacts:read');
    const commenter = await agent('guest');
    const definition = (list: { tools: { name: string; description: string }[] }) =>
      list.tools.find(({ name }) => name === 'artifacts_comments_create');
    assert.match(definition(await mine('tools/list'))!.description, /AI-attributed/);
    assert.match(definition(await mine('tools/list', {}, 'fr-CA'))!.description, /attribués à l’IA/);
    assert.equal(definition(await reader('tools/list')), undefined);

    const target = { id: 'part.intro', role: 'heading', text: 'One important section' };
    const comments = [{ text: 'Review the whole page.' }, { text: 'Check this section.', target }];
    const command = { idempotencyKey: 'first-batch', comments };
    const code = (response: any) => {
      assert.equal(response.isError, true, JSON.stringify(response));
      return response.structuredContent.code ?? response.structuredContent.error?.code;
    };
    assert.equal((await reader('create', command)).status, 403);
    assert.equal(code(await commenter('create', command)), 'not_found');
    assert.equal(code(await mine('create', { ...command, artifactId: randomUUID() })), 'not_found');
    for (const bad of [[], Array.from({ length: 26 }, () => ({ text: 'word' })),
      [{ text: ' ' }], [{ text: 'é'.repeat(4097) }], [{ text: 'hello', target: null }]]) {
      assert.equal(code(await mine('create', { ...command, comments: bad })), 'invalid_request');
    }
    assert.equal(code(await mine('create', { ...command, idempotencyKey: ' ' })), 'invalid_request');
    assert.equal(code(await mine('create', { ...command, comments: [{ text: 'hello\u202Eworld' }] })), 'hidden_characters');
    for (const [patch, expected] of [
      [{ id: 'absent' }, 'target_not_found'],
      [{ role: 'paragraph' }, 'target_not_found'],
      [{ text: 'Old text' }, 'target_not_found'],
      [{ id: 'duplicate', role: 'paragraph', text: 'Same' }, 'target_ambiguous'],
      [{ id: 'hidden', text: 'Invisible heading' }, 'target_unverifiable'],
    ] as const) {
      const response = await mine('create', { ...command, comments: [comments[0], { ...comments[1], target: { ...target, ...patch } }] });
      assert.equal(code(response), expected);
      assert.equal(response.structuredContent.index, 1);
    }
    assert.equal(code(await mine('create', { ...command, artifactId: active.artifactId })), 'target_unverifiable');
    assert.deepEqual((await mine('list')).structuredContent.items, [], 'refused batches leave no page comments');

    const created = await mine('create', command);
    assert.equal(created.isError, false, JSON.stringify(created));
    assert.deepEqual(created.structuredContent.items.map((item: { targetStatus: string }) => item.targetStatus), ['page', 'verified']);
    assert.deepEqual(await mine('create', command), created);
    assert.equal(code(await mine('create', { ...command, comments: [{ text: 'Changed batch' }] })), 'conflict');
    const rows = (await mine('list')).structuredContent.items as any[];
    assert.deepEqual(rows.map((r) => [r.body, r.origin, r.via, r.threadReleaseId, r.approval]),
      comments.map(({ text }) => [text, 'ai', 'pages-mcp', releaseId, null]));
    assert.equal(rows[0].reviewAnchor, undefined);
    assert.deepEqual(rows[1].reviewAnchor.elements.map(({ id, role, text }: typeof target) => ({ id, role, text })), [target]);

    const page = await openPagesBrowser(t, port, owner);
    await page.goto(`${site}/p/${artifactId}`);
    await page.locator('[data-anchor-survey=settled]').waitFor();
    const pin = page.locator('button.st-review-pin[data-pin-index="2"]');
    await pin.waitFor();
    await pin.click();
    await page.getByText('Check this section.', { exact: true }).waitFor();
    const mark = page.locator('.review-marks rect');
    await mark.waitFor();
    const outline = await mark.boundingBox();
    const element = await page.frameLocator('iframe.published-page').getByRole('heading', { name: target.text }).boundingBox();
    assert.ok(outline && element && Math.abs(outline.y - element.y) < 2, 'the selected pin outlines the target');

    const dynamicOwner = await sign('dynamic-owner');
    const dynamicHtml = html + '<style>#drawn {display:block;width:100px;height:40px;margin-top:32px}</style><script>' +
      'const drawing = document.createElementNS("http://www.w3.org/2000/svg", "svg"); drawing.id = "drawn";' +
      'drawing.setAttribute("role", "img"); drawing.setAttribute("aria-label", "Drawing built on open");' +
      'drawing.innerHTML = \'<circle cx="20" cy="20" r="15"/>\'; document.body.append(drawing);</script>';
    const dynamic = await publishAndRead(call, dynamicOwner, dynamicHtml, withReader(dynamicHtml));
    const dynamicAgent = await agent('dynamic-owner');
    const declared = { mode: 'declared', id: 'drawn', role: 'img', text: 'Drawing built on open' };
    const dynamicCommand = { artifactId: dynamic.artifactId, idempotencyKey: 'declared-batch', comments: [
      { text: 'Review the drawing.', target: declared },
      { text: 'Keep this unmatched thread.', target: { ...declared, id: 'never-added' } },
    ] };
    for (const [patch, expected] of [
      [{ id: ' ' }, 'invalid_request'], [{ mode: 'automatic' }, 'invalid_request'],
      [{ text: 'x'.repeat(257) }, 'invalid_request'], [{ text: '\u0000' }, 'invalid_target'],
      [{ role: 'column' }, 'invalid_target'],
    ] as const) {
      assert.equal(code(await dynamicAgent('create', { ...dynamicCommand,
        comments: [dynamicCommand.comments[0], { text: 'Malformed', target: { ...declared, ...patch } }] })), expected);
    }
    assert.deepEqual((await dynamicAgent('list', { artifactId: dynamic.artifactId })).structuredContent.items, []);
    const dynamicCreated = await dynamicAgent('create', dynamicCommand);
    assert.equal(dynamicCreated.isError, false, JSON.stringify(dynamicCreated));
    assert.deepEqual(dynamicCreated.structuredContent.items.map((item: { targetStatus: string }) => item.targetStatus),
      ['declared', 'declared']);
    assert.deepEqual(await dynamicAgent('create', dynamicCommand), dynamicCreated);
    assert.equal(code(await dynamicAgent('create', { ...dynamicCommand, comments: [{ text: 'Review the drawing.', target }] })), 'conflict');

    const dynamicPage = await openPagesBrowser(t, port, dynamicOwner);
    await dynamicPage.goto(`${site}/p/${dynamic.artifactId}`);
    await dynamicPage.locator('[data-anchor-survey=settled]').waitFor();
    const dynamicPins = dynamicPage.locator('button.st-review-pin');
    assert.equal(await dynamicPins.count(), 1);
    await dynamicPins.first().click();
    await dynamicPage.getByText('Review the drawing.', { exact: true }).waitFor();
    const drawingMark = dynamicPage.locator('.review-marks rect');
    await drawingMark.waitFor();
    const drawingBox = await dynamicPage.frameLocator('iframe.published-page')
      .getByRole('img', { name: declared.text }).boundingBox();
    const drawingOutline = await drawingMark.boundingBox();
    assert.ok(drawingOutline && drawingBox && Math.abs(drawingOutline.y - drawingBox.y) < 2);
    assert.equal(drawingBox.height, 40, 'the published stylesheet sized the drawing');
    await dynamicPage.getByRole('button', { name: 'All threads', exact: true }).click();
    await dynamicPage.getByText('Keep this unmatched thread.', { exact: true }).click();
    await dynamicPage.getByText('Anchor needs review', { exact: true }).waitFor();
  });

test('creation rate limits account attempts and bounds concurrent batches', async () => {
  let now = 0;
  const admit = createCommentAdmission(() => now);
  const result = { ok: true, items: [] } as const;
  for (let i = 0; i < commentCreateRate; i++) assert.equal((await admit('account', async () => ({ ...result, items: [] }))).ok, true);
  assert.deepEqual(await admit('account', async () => ({ ...result, items: [] })), { ok: false, code: 'rate_limited' });
  now += 60_000;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const run = async () => { await hold; return { ok: true as const, items: [] }; };
  const first = admit('account', run);
  const second = admit('other', run);
  assert.deepEqual(await admit('third', run), { ok: false, code: 'comments_busy' });
  release();
  for (const pending of [first, second]) assert.equal((await pending).ok, true);
});
