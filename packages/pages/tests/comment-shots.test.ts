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
      if (r.isError && codeOf(r) === 'comment_changed') { // a waiting thread answers with its fresh seen
        const fresh = await waitingSeen(sub, threadId);
        if (fresh && fresh !== seen) r = await tool(sub, 'reply', { threadId, body, idempotencyKey: key, seen: fresh });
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
      await summary.waitFor({ timeout: 30_000 });
      await summary.click();
      await panelOf(page).getByText(snippet(question)).first().waitFor({ timeout: 15_000 });
    };
    const capture = async (page: Page, base: string, width: number, scheme: string) => {
      if (!output) return;
      await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
      await page.screenshot({ path: join(output, `${base}-${width}-${scheme}.png`), animations: 'disabled' });
    };
    // One file per width and theme: reload at that size, open the thread, optional agent menu.
    const captureSet = async (page: Page, base: string, question: string,
      opts: { agentMenu?: boolean; before?: () => Promise<void> } = {}) => {
      let done = 0;
      for (const scheme of ['light', 'dark'] as const) for (const width of [390, 1440]) {
        try {
          if (opts.before) await opts.before();
          await gotoPage(page, width, scheme);
          await openThread(page, question);
          if (opts.agentMenu) {
            const agent = panelOf(page).getByRole('button', { name: /Agent :/ });
            await agent.waitFor({ timeout: 15_000 });
            await agent.click();
            await panelOf(page).locator('.follow-menu').waitFor({ timeout: 15_000 });
          }
          await capture(page, base, width, scheme);
          done += 1;
        } catch (e) { console.log(`COMMENT-SHOTS capture failed ${base}-${width}-${scheme}: ${String(e).split('\n')[0]}`); }
      }
      return done;
    };
    const createThread = async (page: Page, block: string, question: string) => {
      await gotoPage(page, 1440, 'light');
      await page.getByRole('button', { name: /Commentaires/ }).click();
      await page.getByRole('button', { name: 'Bloc', pressed: true, exact: true }).waitFor({ timeout: 30_000 });
      const target = block === 'titre'
        ? frameOf(page).getByRole('heading', { name: 'Cabane de jardin' })
        : frameOf(page).locator('p').filter({ hasText: block }).first();
      const composer = page.getByRole('dialog', { name: 'Nouveau commentaire' });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await target.click();
        try { await composer.getByPlaceholder(/Rédigez le commentaire/).waitFor({ timeout: 10_000 }); break; }
        catch { if (attempt === 1) throw new Error('composer did not open'); }
      }
      await composer.getByRole('textbox').fill(question);
      await composer.getByRole('button', { name: 'Publier', exact: true }).click();
      // Soft: the thread may only appear after a reload; the MCP list checks it exists.
      await panelOf(page).getByText(snippet(question)).first().waitFor({ timeout: 15_000 }).catch(() => undefined);
    };

    // 1. Lina asks her AI (Lina's screen, the answer in the thread).
    try {
      await createThread(pages.lina, 'contre le mur', Q.linaIa);
      const threadId = await threadOf(Q.linaIa);
      const r = threadId && await aiReply('lina', threadId, A.linaIa, 'shots-1');
      const done = await captureSet(pages.lina, '01-lina-demande-a-son-ia-lina', Q.linaIa);
      say(`01 ${r && r.isError === false && done === 4 ? 'possible' : 'pas-possible'} lina-ai reply=${JSON.stringify(codeOf(r ?? { status: 'no-thread' }))} captures=${done}/4`);
    } catch (e) { say(`01 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 2. Noé asks his AI (Noé's screen). His agent is not the owner: the reply is refused.
    try {
      await createThread(pages.noe, 'trois mètres sur deux', Q.noeIa);
      const threadId = await threadOf(Q.noeIa);
      const r = threadId ? await aiReply('noe', threadId, A.noeIa, 'shots-2') : undefined;
      const done = await captureSet(pages.noe, '02-noe-demande-a-son-ia-pas-possible-noe', Q.noeIa);
      say(`02 ${r && r.isError === false ? 'possible' : 'pas-possible'} noe-ai code=${JSON.stringify(codeOf(r ?? { status: 'no-thread' }))} captures=${done}/4`);
    } catch (e) { say(`02 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 3. Noé wants Lina's AI: direct attempt refused, then Lina relays through her AI.
    try {
      await createThread(pages.noe, 'commence en avril', Q.relais);
      const threadId = await threadOf(Q.relais);
      const direct = threadId ? await aiReply('noe', threadId, A.noeIa, 'shots-3-direct') : undefined;
      const relay = threadId ? await aiReply('lina', threadId, A.relais, 'shots-3-relay') : undefined;
      const doneNoe = await captureSet(pages.noe, '03-noe-veut-lia-de-lina-noe', Q.relais);
      const doneLina = await captureSet(pages.lina, '03-noe-veut-lia-de-lina-lina', Q.relais);
      say(`03 ${relay && relay.isError === false ? 'possible' : 'pas-possible'} direct-noe code=${JSON.stringify(codeOf(direct ?? { status: 'no-thread' }))} lina-relay code=${JSON.stringify(codeOf(relay ?? { status: 'no-thread' }))} captures=${doneNoe + doneLina}/8`);
    } catch (e) { say(`03 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 4. Two AIs in one thread: hers answers, his own AI cannot add a second answer.
    try {
      await createThread(pages.noe, 'titre', Q.deuxIa);
      const threadId = await threadOf(Q.deuxIa);
      const hers = threadId ? await aiReply('lina', threadId, A.deuxIa, 'shots-4-lina') : undefined;
      const his = threadId ? await aiReply('noe', threadId, A.noeDeux, 'shots-4-noe') : undefined;
      const doneLina = await captureSet(pages.lina, '04-deux-ia-dans-un-fil-pas-possible-lina', Q.deuxIa);
      const doneNoe = await captureSet(pages.noe, '04-deux-ia-dans-un-fil-pas-possible-noe', Q.deuxIa);
      say(`04 ${his && his.isError === false ? 'possible' : 'pas-possible'} lina-ai code=${JSON.stringify(codeOf(hers ?? { status: 'no-thread' }))} noe-ai code=${JSON.stringify(codeOf(his ?? { status: 'no-thread' }))} captures=${doneLina + doneNoe}/8`);
    } catch (e) { say(`04 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 5. The AI is away (key accepted, no signed question yet), then comes back and answers.
    try {
      await createThread(pages.lina, 'commence en avril', Q.attente);
      const accepted = await tool('lina', 'follow', { key: followKey });
      const away = await captureSet(pages.lina, '05-ia-absente-puis-de-retour-attente-lina', Q.attente, { agentMenu: true });
      const beat = await heartbeat();
      const threadId = await threadOf(Q.attente);
      const r = threadId ? await aiReply('lina', threadId, A.attente, 'shots-5') : undefined;
      const back = await captureSet(pages.lina, '05-ia-absente-puis-de-retour-reponse-lina', Q.attente,
        { agentMenu: true, before: async () => { await heartbeat(); } });
      say(`05 ${accepted.isError === false && r && r.isError === false ? 'possible' : 'pas-possible'} follow=${JSON.stringify(codeOf(accepted))} heartbeat=${beat} reply=${JSON.stringify(codeOf(r ?? { status: 'no-thread' }))} captures=${away + back}/8`);
    } catch (e) { say(`05 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 6. Noé has no AI: no agent icon for a non-owner, and his agent can neither follow nor reply.
    try {
      await createThread(pages.noe, 'contre le mur', Q.sansIa);
      const follow = await tool('noe', 'follow', { key: followKey });
      const threadId = await threadOf(Q.sansIa);
      const reply = threadId ? await aiReply('noe', threadId, A.noeIa, 'shots-6') : undefined;
      const done = await captureSet(pages.noe, '06-noe-sans-ia-noe', Q.sansIa);
      say(`06 possible noe-ai-absent follow=${JSON.stringify(codeOf(follow))} reply=${JSON.stringify(codeOf(reply ?? { status: 'no-thread' }))} captures=${done}/4`);
    } catch (e) { say(`06 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 7. Resolve, then reopen: every thread action visible, then the resolved thread, per size/theme.
    try {
      await createThread(pages.noe, 'contre le mur', Q.resoudre);
      let done = 0;
      for (const scheme of ['light', 'dark'] as const) for (const width of [390, 1440]) {
        try {
          const page = pages.lina;
          await gotoPage(page, width, scheme);
          await openThread(page, Q.resoudre);
          const panel = panelOf(page);
          await panel.getByRole('button', { name: 'Résoudre', exact: true }).waitFor({ timeout: 15_000 });
          await capture(page, '07-resoudre-puis-rouvrir-actions-lina', width, scheme); done += 1;
          const answer = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/lifecycle'));
          await panel.getByRole('button', { name: 'Résoudre', exact: true }).click();
          await answer;
          await panel.getByRole('button', { name: 'Réouvrir', exact: true }).waitFor({ timeout: 15_000 });
          await capture(page, '07-resoudre-puis-rouvrir-resolu-lina', width, scheme); done += 1;
          const back = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/lifecycle'));
          await panel.getByRole('button', { name: 'Réouvrir', exact: true }).click();
          await back;
          await panel.getByRole('button', { name: 'Résoudre', exact: true }).waitFor({ timeout: 15_000 });
        } catch (e) { console.log(`COMMENT-SHOTS capture failed 07-${width}-${scheme}: ${String(e).split('\n')[0]}`); }
      }
      say(`07 ${done === 8 ? 'possible' : 'pas-possible'} resolve-reopen captures=${done}/8`);
    } catch (e) { say(`07 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 8. A decision entrusted to Noé: ask for it in a thread and record every action the panel offers.
    let decisionThread = false;
    try {
      await createThread(pages.lina, 'trois mètres sur deux', Q.decision);
      decisionThread = true;
      const buttons = await panelOf(pages.lina).locator('button').evaluateAll((els) =>
        els.map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim()).filter(Boolean));
      const doneLina = await captureSet(pages.lina, '08-decision-confiee-a-noe-pas-possible-lina', Q.decision);
      const doneNoe = await captureSet(pages.noe, '08-decision-confiee-a-noe-pas-possible-noe', Q.decision);
      say(`08 pas-possible no decision or assign action in thread panel; buttons=[${buttons.join(' | ')}] captures=${doneLina + doneNoe}/8`);
    } catch (e) { say(`08 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    // 9. After the decision: Noé decides as an ordinary reply; Lina and a viewer reader see that reply.
    try {
      assert.ok(decisionThread, 'situation 08 thread missing');
      await gotoPage(pages.noe, 1440, 'light');
      await openThread(pages.noe, Q.decision);
      await panelOf(pages.noe).locator('.reply textarea').fill(A.decisionNoe);
      await panelOf(pages.noe).getByRole('button', { name: 'Répondre', exact: true }).click();
      await panelOf(pages.noe).getByText(snippet(A.decisionNoe)).waitFor({ timeout: 15_000 });
      const doneLina = await captureSet(pages.lina, '09-apres-la-decision-pas-possible-lina', Q.decision);
      const doneLecteur = await captureSet(pages.lecteur, '09-apres-la-decision-pas-possible-lecteur', Q.decision);
      say(`09 pas-possible decision shown only as a plain reply captures=${doneLina + doneLecteur}/8`);
    } catch (e) { say(`09 pas-possible setup failed: ${String(e).split('\n')[0]}`); }

    if (output) await writeFile(join(output, 'verdicts.txt'), verdicts.join('\n') + '\n');
  });
