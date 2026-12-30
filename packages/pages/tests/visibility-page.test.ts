import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createOidcSession } from '../server/adapters/oidc.ts';
import { createZipReader } from '../server/adapters/zip.ts';
import { userKeyFor } from '../server/adapters/s3.ts';
import { send } from '../server/app.ts';
import { createSiteRouter, errorFor, RequestError } from '../server/router.ts';
import { deleteConfirmationPath } from '../server/v1/delete-confirmation.ts';
import type { SiteActor } from '../server/ports.ts';
import { AccountRefused, CheckRefused, type PublicPages, type PublicState, type Visibility } from '../server/v1/public-pages.ts';
import { visibilityPage } from '../server/v1/visibility-page.ts';
import type { AccountState, Refusal } from '../server/v1/public-checks.ts';
import type { Verdict } from '../server/v1/public-rules.ts';
import { createShell } from '../shell/svelte/host.ts';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, rawBase, sameOrigin, signIn, site } from './fixtures/v0/server-http.ts';

type SiteOptions = Parameters<typeof createSiteRouter>[0];
const id = 'a0000000-0000-4000-8000-000000000001';
const ref = 'b0000000-0000-4000-8000-000000000002';
const version = 'd0000000-0000-4000-8000-000000000003';
const path = (to: string) => `/p/${id}/visibility?to=${to}`;

/** The real router and the real session over HTTP, with the headers of app.ts. One page and one deletion stand for the database. */
async function fixture(t: TestContext, { readOnly = false, option = true, title = 'A <b>title</b>' } = {}) {
  const idp = await startFakeIdp(t, site);
  const state = { visibility: 'private' as Visibility, approved: 0, refusal: '', blocked: false, seen: {} as Partial<PublicState>,
    verdict: null as Verdict | null, afterChange: () => {}, account: undefined as AccountState | undefined, causedSuspension: false };
  const allow = (sub: string, readingState = false) => {
    if (state.refusal === 'lost') throw new Error('database lost');
    if (sub !== 'owner') throw new RequestError(404, 'page_not_found');
    if (readingState && (state.refusal === 'check_refused' || state.refusal === 'provider_unavailable')) return;
    if (state.refusal === 'check_refused') throw new CheckRefused([{ code: 'password_field', path: '<a>.html', line: 42 }, { code: 'too_large', maxMiB: 4 }]);
    if (state.refusal === 'provider_unavailable') throw new RequestError(503, state.refusal);
    if (state.refusal === 'suspended' || state.refusal === 'rate_limited') throw new AccountRefused({ code: state.refusal,
      retryAt: '2026-12-30T12:01:00Z', retryAfterSeconds: 60, reasons: [], limit: 'hour' } as unknown as Refusal);
    if (state.refusal) throw new RequestError(state.refusal === 'email_not_verified' ? 403 : 409, state.refusal);
  };
  const publicPages: Pick<PublicPages, 'look' | 'setVisibility' | 'publicUrl' | 'settings' | 'lookAtOwner' | 'setBlocked' | 'setAccepted' | 'liftSuspension'> = {
    async look(_id, { sub, admin }, wanted, forShare) {
      if (!admin) allow(sub, wanted === 'private');
      return { title, visibility: state.visibility, isOwner: !admin, blocked: state.blocked, state: state.visibility === 'private' ? undefined
        : { visibility: state.visibility, publicState: 'open', publicReleaseId: id, reasons: [], ...state.seen },
        currentCheck: state.verdict ? { verdict: state.verdict, reasons: [] } : undefined,
        checkedReleaseId: version, account: state.account, causedSuspension: state.causedSuspension,
        openEligibility: forShare && !admin ? (state.account?.suspension ? 'suspended' : 'allowed') : undefined,
        review: admin ? { releaseId: version, verdict: state.verdict, reasons: state.verdict === 'refused' ? [{ code: 'password_field', path: 'index.html', line: 42 }] : [] } : undefined };
    },
    settings: { maxOpenPages: 10, contact: 'pages@example.test' },
    async liftSuspension(_id, actor) {
      assert.equal(actor.admin, true);
      if (state.account) state.account = { ...state.account, suspension: undefined };
    },
    lookAtOwner: async () => ({ title, blocked: state.blocked }),
    async setAccepted(artifactId, releaseId, { admin }, accepted) {
      assert.deepEqual([artifactId, releaseId, admin], [id, version, true]);
      state.verdict = accepted ? 'ok' : 'refused';
    },
    async setBlocked(_id, _actor, wanted) {
      state.blocked = wanted;
      if (wanted) state.visibility = 'private';
    },
    async setVisibility(artifactId, { sub, admin }, wanted, via) {
      if (!admin) allow(sub);
      assert.deepEqual([artifactId, via], [id, 'site']);
      state.visibility = wanted;
      state.afterChange();
      return { status: 'changed', visibility: wanted };
    },
    publicUrl: (artifactId) => `https://${artifactId}.${rawBase}/`,
  };
  const auth = createOidcSession({ siteOrigin: site, issuer: idp.issuer, sessionEncryptionKey: Buffer.alloc(32, 1),
    adminEmails: 'admin@example.test' });
  const mine = (found: string, actorId: string) => found === ref && actorId === userKeyFor(idp.issuer, 'owner');
  const route = createSiteRouter({ shell: createShell(site, rawBase, 'v0'), auth, zip: createZipReader(), ready: async () => undefined,
    comments: { enabled: false }, v1: { readOnly, browserUpload: false, ...(option && { publicPages }), artifacts: {
      profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE), actor: auth.artifactsActor,
      confirmation: { read: async (found: string, actorId: string) => {
          if (state.refusal === 'lost') throw new Error('database lost');
          return mine(found, actorId) ? { artifactId: id, title, approved: state.approved > 0 } : undefined;
        },
        approve: async (found: string, actorId: string) => mine(found, actorId) && (state.approved += 1) > 0 } } } } as unknown as SiteOptions);
  const server = createServer(async (req, res) => {
    const target = req.url!;
    res.setHeader('Referrer-Policy', 'no-referrer');
    await send(req, res, await route({ req, target, path: target.split('?', 1)[0], origin: site }).catch(errorFor));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as AddressInfo;
  const call = client(port);
  const sign = (sub: string, returnTo?: string) => signIn(call, (url) => idp.authorize(url, { claims: { sub, email: `${sub}@example.test` } }), returnTo);
  const browse = async (sub: string, language = 'en-US,en;q=0.9') => {
    const page = await openPagesBrowser(t, port, await sign(sub));
    await page.setExtraHTTPHeaders({ 'Accept-Language': language });
    return page;
  };
  return { state, call, sign, idp, browse };
}

test('a click opens the page to everyone, another one closes it', { timeout: 60_000 }, async (t) => {
  const { state, browse } = await fixture(t);
  const page = await browse('owner');
  await page.goto(site + path('neutral'));
  const text = await page.locator('main').innerText();
  for (const part of ['A <b>title</b>\n', `https://${id}.${rawBase}/`, 'Anyone can read and copy this page.',
    'Each checked version will be public.']) assert.ok(text.includes(part), text);
  assert.equal(await page.locator('main > h1 + p > strong').innerText(), 'A <b>title</b>');
  assert.equal(await page.locator('code.plain-value').innerText(), `https://${id}.${rawBase}/`);
  assert.equal(state.visibility, 'private', 'looking changes nothing');
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.getByRole('heading', { name: 'Public page' }).waitFor();
  assert.deepEqual([state.visibility, page.url()], ['neutral', site + path('neutral')]);
  assert.equal(await page.getByRole('link', { name: 'View' }).getAttribute('href'), `https://${id}.${rawBase}/`);
  await page.getByRole('button', { name: 'Make private' }).click();
  await page.getByRole('heading', { name: 'Private page' }).waitFor();
  assert.deepEqual([state.visibility, page.url()], ['private', site + path('private')]);
  assert.equal(await page.getByRole('link', { name: 'Make public' }).getAttribute('href'), '?to=neutral');
});

test('an administrator closes the page, then blocks and unblocks the account of its owner', { timeout: 60_000 }, async (t) => {
  const { state, browse } = await fixture(t);
  state.visibility = 'neutral';
  const page = await browse('admin');
  await page.goto(site + path('private'));
  await page.getByRole('button', { name: 'Make private' }).click();
  await page.getByRole('heading', { name: 'Private page' }).waitFor();
  assert.equal(state.visibility, 'private');
  assert.equal(await page.getByRole('link', { name: 'Make public' }).count(), 0);
  await page.getByRole('link', { name: 'Block' }).click();
  await page.getByText('A <b>title</b>', { exact: true }).waitFor();
  await page.getByText('This account can no longer publish.').waitFor();
  await page.getByText('Their public pages will close.').waitFor();
  // After each click, the state: a second click on the same place never does the opposite.
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.getByRole('heading', { name: 'Account blocked' }).waitFor();
  assert.equal(state.blocked, true);
  assert.equal(await page.getByRole('button', { name: 'Confirm', exact: true }).count(), 0);
  await page.getByRole('link', { name: 'Unblock' }).click();
  await page.getByRole('heading', { name: 'Unblock account?' }).waitFor();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.getByRole('heading', { name: 'Private page' }).waitFor();
  assert.equal(state.blocked, false);
});

test('an administrator refuses the present version, then accepts it', async (t) => {
  const { state, call, sign } = await fixture(t);
  Object.assign(state, { visibility: 'neutral', verdict: 'ok' });
  const [admin, owner] = [await sign('admin'), await sign('owner')];
  const send = (to: string, Cookie = admin, method = 'POST') => call(path(to), { method, headers: { ...sameOrigin(site), Cookie } });
  const show = async (Cookie = admin) => (await call(path('private'), { headers: { Cookie } })).body;
  const link = (to: string, label: string) => new RegExp(`<a href="\\?to=${to}&amp;version=${version}"[^>]*><svg[^>]*>.*?</svg>${label}</a>`);
  const form = (to: string) =>
    new RegExp(`<form method="post" action="\\?to=${to}&amp;version=${version}"><button>Valider</button></form>`);
  const accept = 'Accepter';
  const refuse = 'Refuser';
  let body = await show();
  assert.deepEqual([body.includes(accept), link('refuse', refuse).test(body)], [false, true]);
  assert.doesNotMatch(await show(owner), /version=/, 'the owner decides nothing');
  const decision = path(`refuse&version=${version}`);
  const login = `/auth/login?${new URLSearchParams({ return_to: decision })}`;
  const signedOut = await call(decision);
  assert.deepEqual([signedOut.status, signedOut.headers.location], [303, login]);
  const confirmation = await send(`refuse&version=${version}`, admin, 'GET');
  assert.equal(confirmation.status, 200);
  assert.match(confirmation.body, form('refuse'));
  assert.equal(state.verdict, 'ok');
  const { status, headers } = await send(`refuse&version=${version}`);
  assert.deepEqual([status, headers.location, state.verdict], [303, path('private'), 'refused']);
  state.visibility = 'private';
  body = await show();
  assert.deepEqual([link('accept', accept).test(body), body.includes(refuse), body.includes('>index.html:42</code>')], [true, false, true]);
  const acceptance = await send(`accept&version=${version}`, admin, 'GET');
  assert.match(acceptance.body, />index\.html:42<\/code>/);
  assert.match(acceptance.body, form('accept'));
  assert.equal(state.verdict, 'refused');
  for (const [to, Cookie, method, expected] of [[`accept&version=${version}`, owner, 'POST', 400], [`refuse&version=${version}`, admin, 'GET', 404],
    ['accept', admin, 'POST', 400], ['accept&version=other', admin, 'POST', 400], [`accept&version=${version}&more=1`, admin, 'POST', 400]] as const) {
    assert.equal((await send(to, Cookie, method)).status, expected, to);
  }
  assert.equal((await send(`accept&version=${version}`)).status, 303);
  assert.equal(state.verdict, 'ok');
});

test('an administrator whose email is not verified is not offered the block link', async () => {
  const pages = { settings: { contact: 'pages@example.test', maxOpenPages: 10 },
    publicUrl: (artifactId: string) => `https://${artifactId}.${rawBase}/`,
    look: async () => ({ title: 'A page', visibility: 'neutral', isOwner: false, blocked: false,
      state: { visibility: 'neutral', publicState: 'open', publicReleaseId: id, reasons: [] },
      review: undefined, currentCheck: undefined, account: undefined }) } as unknown as PublicPages;
  const actor = (emailVerified: boolean): SiteActor =>
    ({ iss: site, sub: 'admin', email: 'admin@example.test', emailVerified, name: 'Admin', exp: 0, admin: true });
  const show = async (emailVerified: boolean) => (await visibilityPage(pages, id,
    { method: 'GET', search: new URLSearchParams('to=neutral'), actor: actor(emailVerified), readOnly: false, language: 'en' })).text();
  assert.ok(!(await show(false)).includes('href="?to=block"'), 'no block link for an unverified administrator');
  assert.ok((await show(true)).includes('href="?to=block"'), 'the block link stays for a verified administrator');
});

test('a page closed by a block offers the administrator the unblock confirmation', async (t) => {
  const { state, call, sign } = await fixture(t);
  Object.assign(state, { visibility: 'private', blocked: true });
  const headers = { ...sameOrigin(site), Cookie: await sign('admin'), 'Accept-Language': 'en' };
  const { body } = await call(path('private'), { headers });
  assert.match(body, /<\/svg>Account blocked<\/h1>/);
  assert.doesNotMatch(body, /open to everyone|https:/);
  assert.match(body, /<a href="\?to=unblock"[^>]*><svg[^>]*>.*?<\/svg>Unblock<\/a>/);
  assert.equal((await call(path('unblock'), { method: 'POST', headers })).status, 303);
  assert.match((await call(path('private'), { headers })).body, /<\/svg>Private page<\/h1>/);
});

test('an open page tells when its present version waits or is refused, and what visitors see meanwhile', async (t) => {
  const { state, call, sign } = await fixture(t);
  state.visibility = 'neutral';
  const [owner, admin] = [await sign('owner'), await sign('admin')];
  const show = async (Cookie = owner) => (await call(path('neutral'), { headers: { Cookie } })).body;
  const [older, link] = [/<p>L’ancienne version reste visible\.<\/p>/, `<a href="https://${id}.${rawBase}/"`];
  state.seen = { publicState: 'waiting', publicReleaseId: null };
  const waiting = await show();
  assert.match(waiting, /<\/svg>Vérification…<\/h1>.*<p>Quelques secondes\.<\/p>.*<a href="\?to=neutral"[^>]*><svg[^>]*>.*?<\/svg>Actualiser<\/a>/);
  assert.ok(!waiting.includes(link) && !older.test(waiting) && waiting.includes('Rendre privée'), waiting);
  assert.match(await show(admin), /Quelques secondes\./);
  state.seen = { publicState: 'refused', reasons: [{ code: 'leaves_page', path: 'app.js', line: 3 }] };
  const refused = await show();
  assert.match(refused, /<\/svg>Page refusée<\/h1>.*>app\.js:3<\/code>/);
  assert.ok(refused.includes(link) && older.test(refused), refused);
  state.seen = { publicState: 'refused', reasons: [{ code: 'administrator' }] };
  assert.match(await show(), /<p>Refus par un administrateur<\/p><p>Contacte un administrateur\.<\/p>/);
  for (const code of ['check_refused', 'provider_unavailable']) {
    state.refusal = code;
    const { body } = await call(path('neutral'), { method: 'POST', headers: { ...sameOrigin(site), Cookie: owner } });
    assert.match(body, older);
    assert.ok(body.includes(link));
    assert.match(body, /<form method="post" action="\?to=private"><button><svg[^>]*>.*?<\/svg>Rendre privée<\/button>/);
  }
});

test('a click confirms a deletion', { timeout: 60_000 }, async (t) => {
  const { state, browse } = await fixture(t);
  const page = await browse('owner');
  await page.goto(site + deleteConfirmationPath + ref);
  assert.equal(await page.getByRole('link', { name: 'Cancel' }).evaluate((node) => node === document.activeElement), true);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.getByRole('heading', { name: 'Approval saved' }).waitFor();
  await page.reload();
  assert.match(await page.locator('main').innerText(), /not deleted yet\.\s+Tell your assistant to finish\./);
  assert.equal(state.approved, 1, 'the result can be read again without a second click');
});

test('the deletion page shows the title as plain text on one line, then the id', async (t) => {
  for (const [title, name] of [[' Two\n lines\u202e <b>"x"</b> ', '<p><strong>Two lines &#60;b&#62;&#34;x&#34;&#60;/b&#62;</strong></p>'], [' ', '']]) {
    const { state, call, sign } = await fixture(t, { title });
    const Cookie = await sign('owner');
    for (const heading of ['Supprimer la page ?', 'Accord enregistré']) {
      const { body } = await call(deleteConfirmationPath + ref, { headers: { Cookie } });
      assert.ok(body.includes(`</svg>${heading}</h1>${name}<p><small>${id}</small></p>`), body);
      state.approved = 1;
    }
  }
});

test('the deletion page tells what to do when the link, the session or the database is missing', async (t) => {
  const { state, call, sign } = await fixture(t);
  const [owner, other] = [await sign('owner'), await sign('other')];
  const open = (Cookie?: string, method = 'GET', dest = 'document') => call(deleteConfirmationPath + ref, { method,
    headers: { ...sameOrigin(site), 'Sec-Fetch-Dest': dest, 'Accept-Language': 'fr', ...(Cookie && { Cookie }) } });
  for (const [answer, status, text] of [[await open(), 401, 'Connexion'], [await open(other), 404, 'Lien non valable'],
    [await open(other, 'POST'), 404, 'Lien non valable'], [await open(owner), 200, 'Supprimer la page ?']] as const) {
    assert.equal(answer.status, status, text);
    assert.ok(answer.body.includes(text), answer.body);
  }
  const fromSite = await open(owner, 'POST', 'empty');
  assert.deepEqual([fromSite.status, fromSite.body], [204, ''], 'the site reads the status');
  state.refusal = 'lost';
  const lost = await open(owner);
  assert.equal(lost.status, 503);
  assert.match(lost.body, /État indisponible/);
});

test('the page speaks the language of the browser and writes the title on one line', async (t) => {
  const { call, sign } = await fixture(t, { title: ' Two\n lines\u202e <b>"x"</b> ' });
  const Cookie = await sign('owner');
  for (const [language, french] of [['fr-CA,en;q=0.8', true], ['de, en-GB;q=0.7, fr;q=0.5', false], ['de', true], [undefined, true]] as const) {
    const { body } = await call(path('neutral'), { headers: { Cookie, ...(language && { 'Accept-Language': language }) } });
    const title = 'Two lines &#60;b&#62;&#34;x&#34;&#60;/b&#62;';
    assert.ok(body.includes(`<p><strong>${title}</strong></p>`), body);
    assert.ok(body.includes(french ? '<html lang="fr">' : '<html lang="en">'));
    assert.ok(body.includes(french ? 'Rendre publique ?' : 'Make public?'));
  }
});

test('the plain page authorizes only its own stylesheet and fixes the logo size', async (t) => {
  const { call, sign } = await fixture(t);
  const { body, headers } = await call(path('neutral'), { headers: { Cookie: await sign('owner') } });
  const css = /<style>([\s\S]*?)<\/style>/.exec(body)?.[1];
  assert.ok(css);
  assert.match(body, /<svg class="brand-logo" width="32" height="32" viewBox="0 0 229\.5 229\.5" aria-hidden="true">/);
  assert.equal(createHash('sha256').update(css).digest('base64'), 'nO0sVpk1drQTQROr2DjN8w8PmjALpl+/Gi8SyP2XpVs=');
  assert.ok(String(headers['content-security-policy']).includes("style-src 'sha256-nO0sVpk1drQTQROr2DjN8w8PmjALpl+/Gi8SyP2XpVs='"));
  assert.doesNotMatch(body, /<script|<link|\sstyle=/i);
});

test('a page outside the account offers the account selection prompt', async (t) => {
  const { call, sign } = await fixture(t);
  const { body } = await call(path('private'), { headers: { Cookie: await sign('other') } });
  assert.match(body, /&amp;prompt=select_account"[^>]*><svg[^>]*>.*?<\/svg>Autre compte<\/a>/);
  const answer = await call('/auth/login?prompt=select_account');
  assert.equal(new URL(String(answer.headers.location)).searchParams.get('prompt'), 'select_account');
});

test('after a click the page shows the state that was read, and a failure never tells that nothing changed', async (t) => {
  const { state, call, sign } = await fixture(t);
  const headers = { ...sameOrigin(site), Cookie: await sign('owner'), 'Accept-Language': 'en' };
  const click = async (to: string) => {
    const answer = await call(path(to), { method: 'POST', headers });
    return answer.status === 303 ? call(String(answer.headers.location), { headers }) : answer;
  };
  state.afterChange = () => { state.visibility = 'private'; };
  assert.match((await click('neutral')).body, /<\/svg>Make public\?<\/h1>/, 'closed again before the page was read');
  state.afterChange = () => { state.visibility = 'neutral'; };
  assert.match((await click('private')).body, /<\/svg>Public page<\/h1>/);
  // The change is made, then its answer is lost.
  state.afterChange = () => { throw new Error('database lost'); };
  const lost = await click('private');
  assert.equal(lost.status, 503);
  assert.match(lost.body, /The change is unconfirmed\./);
  assert.ok(lost.body.includes(`<a href="${path('private')}"`));
  assert.match(lost.body, /<\/svg>Refresh<\/a>/);
  assert.doesNotMatch(lost.body, /nothing|not be saved/i);
  state.refusal = 'lost';
  assert.match((await call(path('neutral'), { headers })).body, /Status unavailable/);
});

test('both pages of a click accept a change only from the site itself', async (t) => {
  const { state, call, sign } = await fixture(t);
  const Cookie = await sign('owner');
  for (const target of [path('neutral'), deleteConfirmationPath + ref]) {
    for (const from of [{ Origin: 'https://example.test', 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' },
      { Origin: site, 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'same-origin' }, {}]) {
      const { status, body } = await call(target, { method: 'POST', headers: { Cookie, 'Sec-Fetch-Dest': 'document', ...from } as Record<string, string> });
      assert.deepEqual([status, JSON.parse(body).code], [403, 'origin_forbidden'], `${target} ${JSON.stringify(from)}`);
    }
  }
  assert.deepEqual([state.visibility, state.approved], ['private', 0]);
});

test('only the signed-in owner, from the site itself, makes the change', async (t) => {
  const { state, call, sign, idp } = await fixture(t);
  const [owner, other] = [await sign('owner'), await sign('other')];
  const post = (headers: Record<string, string>, to = 'neutral') => call(path(to), { method: 'POST', headers });
  const signIn = `/auth/login?${new URLSearchParams({ return_to: path('neutral') })}`;
  for (const answer of [await call(path('neutral')), await post(sameOrigin(site))]) {
    assert.deepEqual([answer.status, answer.headers.location], [303, signIn]);
  }
  await sign('owner', path('neutral'));
  const token = { Authorization: `Bearer ${await idp.accessToken({ sub: 'owner', aud: site, scope: 'pages:artifacts:write', client_id: 'pages-mcp' })}` };
  assert.equal((await post({ ...sameOrigin(site), ...token })).status, 303, 'a token is not a session');
  assert.equal((await post(token)).status, 403);
  for (const origin of ['null', 'https://example.test', `https://${id}.${rawBase}`]) {
    assert.equal((await post({ Cookie: owner, Origin: origin, 'Sec-Fetch-Site': 'same-site' })).status, 403, origin);
  }
  const theirs = await call(path('neutral'), { headers: { Cookie: other, 'Accept-Language': 'en' } });
  assert.equal(theirs.status, 404);
  assert.match(theirs.body, /<\/svg>Page not found<\/h1>/);
  assert.doesNotMatch(theirs.body, /other@example\.test/);
  assert.equal((await post({ ...sameOrigin(site), Cookie: other })).status, 404);
  assert.equal(state.visibility, 'private');
  const seen = await call(path('neutral'), { headers: { Cookie: owner } });
  assert.match(String(seen.headers['content-security-policy']), /^default-src 'none'; form-action 'self'; frame-ancestors 'none'/);
  for (const to of ['public', 'other', 'block', 'unblock', '', 'neutral&to=private']) assert.equal((await call(path(to), { headers: { Cookie: owner } })).status, 400, to);
  for (const [refusal, status, title, text] of [
    ['email_not_verified', 403, 'Publication impossible', 'Ton adresse e-mail n’est pas vérifiée.'],
    ['not_published', 409, 'Publication impossible', 'Cette page n’a aucune version publiée.'],
    ['limit_exceeded', 409, 'Publication impossible', 'Tu as atteint la limite de 10 pages publiques.'],
    ['check_refused', 409, 'Page refusée',
      '<p>Champ de mot de passe</p><code class="plain-value" tabindex="0" title="&#60;a&#62;.html:42">&#60;a&#62;.html:42</code>'],
    ['provider_unavailable', 503, 'Vérification indisponible', 'Réessaie plus tard.'],
    ['own_account', 409, 'Action impossible', 'Un autre administrateur doit agir.'],
    ['lost', 503, 'État indisponible', 'Le changement reste à confirmer.']] as const) {
    state.refusal = refusal;
    const { status: found, body } = await post({ ...sameOrigin(site), Cookie: owner });
    assert.equal(found, status, refusal);
    for (const part of [`<title>${title}</title>`, `</svg>${title}</h1>`, text]) assert.ok(body.includes(part), body);
    if (refusal === 'check_refused') assert.doesNotMatch(body, /Page trop volumineuse|<a>\.html/);
  }
});

test('the page refuses during a read-only period, and does not exist without the option', async (t) => {
  for (const [options, status] of [[{ readOnly: true }, 503], [{ option: false }, 404]] as const) {
    const { call, sign } = await fixture(t, options);
    const headers = { ...sameOrigin(site), Cookie: await sign('owner') };
    for (const method of ['GET', 'POST']) assert.equal((await call(path('neutral'), { method, headers })).status, status);
  }
});

test('the sharing window reads the future address and receives the resulting state as JSON', async (t) => {
  const { call, sign, state } = await fixture(t);
  const headers = { ...sameOrigin(site), Cookie: await sign('owner'), Accept: 'application/json' };
  const read = () => call(`/p/${id}/visibility`, { headers });
  const response = await read();
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { state: 'private', visibility: 'private', publicState: 'private', olderVersionVisible: false,
    openEligibility: 'allowed', publicReleaseId: null, checkedReleaseId: version, isOwner: true, blocked: false,
    publicUrl: `https://${id}.${rawBase}/`, reasons: [], counts: false, causedSuspension: false, contact: 'pages@example.test',
    reportUrl: `mailto:pages%40example.test?subject=%5BSignalement%20Pages%5D%20${id}` });
  state.seen = { publicState: 'waiting', publicReleaseId: null };
  const opened = await call(path('neutral'), { method: 'POST', headers });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.location, undefined);
  const { state: waiting, publicState, olderVersionVisible } = JSON.parse(opened.body);
  assert.deepEqual([waiting, publicState, olderVersionVisible], ['checking', 'waiting', false]);
  const posted = await call(path('neutral'), { method: 'POST', headers: { ...sameOrigin(site), Cookie: headers.Cookie,
    'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(JSON.parse(posted.body).state, 'checking');
  state.seen = { publicState: 'refused', reasons: [{ code: 'card_field', path: 'index.html', line: 1 }] };
  assert.deepEqual(JSON.parse((await read()).body).reasons, state.seen.reasons);
  const noSession = await call(path('private'), { headers: { Accept: 'application/json' } });
  assert.deepEqual([noSession.status, JSON.parse(noSession.body)], [401, { error: { code: 'unauthorized' } }]);
  const wrongMethod = await call(path('private'), { method: 'PUT', headers });
  assert.deepEqual([wrongMethod.status, JSON.parse(wrongMethod.body)], [405, { error: { code: 'method_not_allowed' } }]);
  const wrongOrigin = await call(path('private'), { method: 'POST', headers: { ...headers, Origin: 'https://example.test' } });
  assert.deepEqual([wrongOrigin.status, JSON.parse(wrongOrigin.body)], [403, { error: { code: 'origin_forbidden' } }]);
  for (const [refusal, status] of [['lost', 503], ['not_published', 409], ['email_not_verified', 403], ['limit_exceeded', 409]] as const) {
    state.refusal = refusal;
    const answer = await call(path('neutral'), { method: 'POST', headers });
    assert.deepEqual([answer.status, JSON.parse(answer.body)], [status, { error: { code: refusal === 'lost' ? 'provider_unavailable' : refusal,
      ...(refusal === 'limit_exceeded' && { maxOpenPages: 10 }) } }]);
  }
});

test('a suspension retains the visible release and reports the next step without internal version markers', async (t) => {
  const { call, sign, state } = await fixture(t);
  const owner = await sign('owner');
  const admin = await sign('admin');
  state.visibility = 'neutral';
  state.verdict = 'bad';
  state.seen = { publicState: 'refused' };
  state.causedSuspension = true;
  state.account = { next: { minutes: 60 }, suspension: { code: 'suspended', retryAt: '2026-12-30T12:01:00Z',
    retryAfterSeconds: 60, reasons: [{ code: 'collects', path: 'index.html', line: 3, releaseId: version }] } };
  const get = async (Cookie: string) => JSON.parse((await call(path('private'), { headers: { Cookie, Accept: 'application/json' } })).body);
  const result = await get(owner);
  assert.deepEqual([result.state, result.publicReleaseId, result.counts, result.next, result.causedSuspension],
    ['suspended', id, true, { minutes: 60 }, false]);
  assert.deepEqual(result.reasons, [{ code: 'collects', path: 'index.html', line: 3 }]);
  assert.equal(result.openEligibility, 'suspended');
  assert.equal(result.olderVersionVisible, true);
  const adminData = await get(admin);
  assert.equal(adminData.publicState, 'refused');
  assert.equal(adminData.causedSuspension, false);
  for (const key of ['openEligibility', 'suspension', 'next']) assert.equal(Object.hasOwn(adminData, key), false, key);
  const blocked = await call(path('private'), { headers: { Cookie: owner } });
  assert.match(blocked.body, /Publication suspendue/);
  assert.match(blocked.body, /Données sensibles envoyées ailleurs/);
  assert.match(blocked.body, /Réessaie dans 1 min\./);
  const timed = await call(path('private'), { headers: { Cookie: admin } });
  assert.match(timed.body, /<form method="post" action="\?to=lift">/);
  state.account = { next: { administrator: true }, suspension: { code: 'administrator_required', retryAt: null, retryAfterSeconds: null, reasons: [] } };
  const headers = { ...sameOrigin(site), Cookie: admin };
  const confirmation = await call(path('lift'), { headers });
  assert.match(confirmation.body, /Lever la suspension \?/);
  assert.equal(state.account.suspension?.code, 'administrator_required');
  assert.equal((await call(path('lift'), { headers, method: 'POST' })).status, 303);
  assert.equal(state.account.suspension, undefined);
  assert.equal(state.visibility, 'neutral');
});

test('the JSON window can still read visibility during a read-only period', async (t) => {
  const { call, sign, state } = await fixture(t, { readOnly: true });
  state.visibility = 'neutral';
  const headers = { ...sameOrigin(site), Cookie: await sign('owner'), Accept: 'application/json' };
  assert.equal(JSON.parse((await call(path('private'), { headers })).body).state, 'open');
  const answer = await call(path('private'), { method: 'POST', headers });
  assert.deepEqual([answer.status, JSON.parse(answer.body)], [503, { error: { code: 'pages_read_only' } }]);
});

test('a refused page that is still private offers a way back to the page', async (t) => {
  const { call, sign, state } = await fixture(t);
  const Cookie = await sign('owner');
  const back = `href="/p/${id}"`;
  state.refusal = 'check_refused';
  const answer = await call(path('neutral'), { method: 'POST', headers: { ...sameOrigin(site), Cookie } });
  assert.equal(answer.status, 409);
  assert.ok(answer.body.includes(back), answer.body);
  for (const [refusal, title] of [['suspended', /Publication suspendue/], ['rate_limited', /Trop d’essais/]] as const) {
    state.refusal = refusal;
    const { body } = await call(path('neutral'), { method: 'POST', headers: { ...sameOrigin(site), Cookie } });
    assert.match(body, title);
    assert.ok(body.includes(back), body);
  }
  state.refusal = '';
  state.verdict = 'refused';
  const show = async () => (await call(path('private'), { headers: { Cookie } })).body;
  const refused = await show();
  assert.match(refused, /Page refusée/);
  assert.ok(refused.includes(back), refused);
  // An administrator may have no access to the page itself.
  const seenByAdmin = (await call(path('private'), { headers: { Cookie: await sign('admin') } })).body;
  assert.ok(!seenByAdmin.includes(back) && seenByAdmin.includes('href="/"'), seenByAdmin);
  state.account = { next: { minutes: 60 }, suspension: { code: 'suspended', retryAt: '2026-12-30T12:01:00Z', retryAfterSeconds: 60, reasons: [] } };
  const suspended = await show();
  assert.match(suspended, /Publication suspendue/);
  assert.ok(suspended.includes(back), suspended);
  // An open page is closed instead: it has the button that makes it private.
  state.visibility = 'neutral';
  const open = await show();
  assert.ok(!open.includes(back) && open.includes('<form method="post" action="?to=private">'), open);
});

test('the address without a parameter shows the present state, and changes nothing', async (t) => {
  const { call, sign, state } = await fixture(t);
  const Cookie = await sign('owner');
  const bare = `/p/${id}/visibility`;
  const read = async (address: string) => { const { status, body } = await call(address, { headers: { Cookie } }); return { status, body }; };
  for (const visibility of ['private', 'neutral'] as const) {
    state.visibility = visibility;
    assert.deepEqual(await read(bare), await read(path('private')));
    assert.equal((await read(bare)).status, 200);
  }
  assert.equal((await call(bare, { method: 'POST', headers: { ...sameOrigin(site), Cookie } })).status, 400);
  assert.equal(state.visibility, 'neutral');
  const anonymous = await call(bare);
  assert.deepEqual([anonymous.status, anonymous.headers.location],
    [303, `/auth/login?${new URLSearchParams({ return_to: `${bare}?to=private` })}`]);
});
