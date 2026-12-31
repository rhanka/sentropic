import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site } from './fixtures/v0/server-http.ts';

// Real captures, on GitHub only (test-pages-db): the page « Cabane de jardin », Lina the
// owner, Noé invited as commenter, a third reader as viewer. An AI is an MCP agent signed
// in as an account (artifacts_comments_*), driven from here; presence is the signed
// follow question. A situation today's Pages cannot show is captured as the real screen
// and named -pas-possible. Output goes to PAGES_COMMENT_SHOTS, or to the follow
// screenshots mount the CI job already forwards (PAGES_FOLLOW_SCREENSHOTS).
const agentTag = '<script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>';
const html = '<!doctype html><title>Cabane de jardin</title>' +
  '<style>html{color-scheme:light dark}body{font:1rem system-ui;max-width:46rem;margin:2rem auto;padding:0 1rem;line-height:1.6}</style>' +
  '<h1 data-anchor-id="titre">Cabane de jardin</h1>' +
  '<p data-anchor-id="mur">La cabane sera placée contre le mur, près de la terrasse.</p>' +
  '<p data-anchor-id="mesure">Elle mesure trois mètres sur deux.</p>' +
  '<p data-anchor-id="avril">Le montage commence en avril.</p>';
const expectedHtml = html.replace('<!doctype html>', '<!doctype html>' + agentTag);
const Q = {
  linaIa: 'La cabane sera au bon endroit, contre le mur près de la terrasse ?',
  noeIa: 'Trois mètres sur deux, c’est suffisant pour ranger les outils ?',
  relais: 'Peux-tu demander à ton IA si le montage en avril gêne la terrasse ?',
  deuxIa: 'Pour le toit, on garde la pente actuelle ou on la relève ?',
  attente: 'Le montage commence bien en avril, même si la terrasse est encore occupée ?',
  sansIa: 'Quelqu’un peut m’aider à placer la cabane contre le mur ?',
  resoudre: 'On résout ce fil une fois l’emplacement choisi près de la terrasse.',
  decision: 'Noé, à toi de décider : trois mètres sur deux ou quatre mètres sur deux ?',
};
const A = {
  linaIa: 'Oui, contre le mur près de la terrasse : elle est à l’abri et le passage reste libre.',
  noeIa: 'Pour les outils, oui : trois mètres sur deux suffisent, le vélo passe aussi.',
  relais: 'Lina me demande de répondre : oui, le montage en avril reste possible, la terrasse se libère avant.',
  deuxIa: 'La pente actuelle suffit : elle évacue la pluie sans relever le mur.',
  noeDeux: 'On relève la pente, ce sera plus sûr sous la pluie.',
  attente: 'Oui, le montage commence en avril : la terrasse se libère juste avant les grands travaux.',
  decisionNoe: 'Je décide : on garde trois mètres sur deux, c’est suffisant pour la cabane.',
};
const snippet = (text: string) => text.slice(0, 42);

test('Pages comment situations, two people, real captures at 390 and 1440 in both themes',
  { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 900_000 }, async (t) => {
    const output = process.env.PAGES_COMMENT_SHOTS ?? process.env.PAGES_FOLLOW_SCREENSHOTS;
    if (output) await mkdir(output, { recursive: true });
    const verdicts: string[] = [];
    const say = (line: string) => { verdicts.push(line); console.log(`COMMENT-SHOTS ${line}`); };
    const { call, sign: signIn, idp, port } = await startReaderStack(t, 'pages_comment_shots');
    const lina = await signIn('lina', 'Lina Roche');
    const noe = await signIn('noe', 'Noé Fabre');
    const lecteur = await signIn('lecteur', 'Mina Leroy');
    const { artifactId, post } = await publishAndRead(call, lina, html, expectedHtml);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'noe@example.test', role: 'commenter' })).status, 204);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'lecteur@example.test', role: 'viewer' })).status, 204);
    await readPublishedPage(call, noe, artifactId, { grantConsent: true, expectedHtml });
    await readPublishedPage(call, lecteur, artifactId, { grantConsent: true, expectedHtml });

    // MCP agents signed in as an account, the way the MCP tests drive them.
    const tokens = new Map<string, Promise<string>>();
    const agentFor = (sub: string) => {
      if (!tokens.has(sub)) tokens.set(sub, idp.accessToken({ sub, aud: site + '/api/v1/mcp/apps/pages',
        scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' }));
      return tokens.get(sub)!;
    };
    type ToolResult = { isError?: boolean; status?: number; structuredContent?: { code?: string; error?: { code?: string }; items?: { threadId: string; body: string; seen?: string }[] } };
    const tool = async (sub: string, name: string, args: object = {}): Promise<ToolResult> => {
      const token = await agentFor(sub);
      const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: `artifacts_comments_${name}`, arguments: { artifactId, ...args } } }) });
      return response.status === 200 ? JSON.parse(response.body).result as ToolResult : { status: response.status };
    };
    const codeOf = (r: ToolResult) => r.structuredContent?.code ?? r.structuredContent?.error?.code ?? r.status;
    const waitingSeen = async (sub: string, threadId: string) => {
      const r = await tool(sub, 'list', { waiting: true });
      const items = r.structuredContent?.items ?? [];
      return items.filter((i) => i.threadId === threadId).at(-1)?.seen;
    };
    const aiReply = async (sub: string, threadId: string, body: string, key: string) => {
      const seen = await waitingSeen(sub, threadId);
      let r = await tool(sub, 'reply', { threadId, body, idempotencyKey: key, ...(seen && { seen }) });
      if (r.isError && !seen) { // a waiting thread of this person answers with its fresh seen
        const fresh = await waitingSeen(sub, threadId);
        if (fresh) r = await tool(sub, 'reply', { threadId, body, idempotencyKey: key, seen: fresh });
      }
      return r;
    };
    const threadOf = async (body: string) => {
      const r = await tool('lina', 'list');
      return (r.structuredContent?.items ?? []).find((i) => i.body === body)?.threadId;
    };

    // The follow session of Lina's AI: a key accepted by MCP, presence by signed questions.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const followKey = createPublicKey(privateKey).export({ format: 'jwk' }).x as string;
    const instance = 'claude:pages-shots:0123456789ab';
    let stored = '0';
    const heartbeat = async () => {
      const time = String(Date.now());
      const text = ['pages-follow-v1', 'GET', site, artifactId, instance, followKey, time, stored].join('\n');
      const r = await call(`/api/follow/${artifactId}`, { headers: {
        'x-pages-follow-instance': instance, 'x-pages-follow-key': followKey, 'x-pages-follow-time': time,
        'x-pages-follow-stored': stored,
        'x-pages-follow-signature': sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64url') } });
      if (r.status === 200) stored = String(JSON.parse(r.body).latest ?? stored);
      return r.status;
    };

    const pages: Record<string, Page> = {
      lina: await openPagesBrowser(t, port, lina, { width: 1440, height: 900 }, 'fr'),
      noe: await openPagesBrowser(t, port, noe, { width: 1440, height: 900 }, 'fr'),
      lecteur: await openPagesBrowser(t, port, lecteur, { width: 1440, height: 900 }, 'fr'),
    };
    const frameOf = (page: Page) => page.frameLocator('iframe.published-page');
    const gotoPage = async (page: Page, width: number, scheme: 'light' | 'dark') => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`${site}/p/${artifactId}`);
      await frameOf(page).getByRole('heading', { name: 'Cabane de jardin' }).waitFor({ timeout: 30_000 });
      await page.locator(`html[data-color-mode="${scheme}"]`).waitFor({ timeout: 10_000 }).catch(() => undefined);
    };
    const panelOf = (page: Page) => page.locator('.st-review-panel');
    const openThread = async (page: Page, question: string) => {
      await page.getByRole('button', { name: /Commentaires/ }).click();
      const summary = panelOf(page).locator('button.summary').filter({ hasText: snippet(question) }).first();
