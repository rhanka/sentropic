// The phone that shares: on the page as it is built and served, 390 px wide, with the authenticator of Chromium.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { PhoneRequest } from '#cluster-mesh/trunk';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { phoneChallenge } from '../../src/ui/phone-key.ts';
import { PHONE, liveBrowser } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';

const revision = 'A'.repeat(22);
const code = 'ABCDEFGH23';
const [review, build, notes] = ['1', '2', '3'].map(digit => 'n-' + digit.repeat(32));
const rows = [
  [review, '1', 'inc-1', 'claude', 'conversation', true, 'Menu review'],
  [build, '1', 'inc-1', null, 'terminal', true, 'The long build of the whole report'],
  [notes, '1', 'inc-1', 'codex', 'conversation', false, 'Private notes'],
] as const;
const text = (size: number, of: number) => Buffer.alloc(size, of).toString('base64url');

/** A phone in front of a workstation that keeps one key, and that shares nothing yet. */
async function phone(t: TestContext, lang: 'fr' | 'en') {
  const browser = await liveBrowser(t, {}, lang === 'fr' ? 'fr-CA' : 'en-US', 'light', { ...PHONE, viewport: { width: 390, height: 844 } },
    { REMOTE_PINNED_NODE_ID: '0123456789abcdef0123456789abcdef' });
  const { page, context, live, origin } = browser;
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  const asked: PhoneRequest[] = [], shared = new Set<string>();
  const state = { key: '', fingerprint: '', list: 0, lose: false };
  let order: Parameters<typeof phoneChallenge>[1] | undefined;
  const unshared = () => rows.filter(([sid]) => !shared.has(sid));
  async function answer(body: PhoneRequest) {
    asked.push(body);
    if (body.op === 'check') return { value: state.key ? { allowed: true, fingerprint: state.fingerprint } : { allowed: false } };
    if (body.op === 'begin') return body.args.code === code ? { value: { nonce: text(32, 1), user: text(16, 2) } } : { code: 'code' };
    if (body.op === 'allow') {
      state.key = body.args.id;
      state.fingerprint = createHash('sha256').update(state.key).digest('hex').slice(0, 16);
      return { value: { fingerprint: state.fingerprint } };
    }
    if (body.op === 'list') {
      order = { scope: 'a'.repeat(64), stamp: 'b'.repeat(64), nonce: text(32, ++state.list + 10), id: state.key, rows: unshared() };
      return { value: { ...order, kept: 1, excluded: 2, other: 3 } };
    }
    if (body.op === 'share') {
      const { pick, client, auth } = body.args;
      const signed = JSON.parse(Buffer.from(client, 'base64url').toString());
      assert.equal(signed.challenge, Buffer.from(await phoneChallenge(origin, order!, pick)).toString('base64url'), 'the tap signs this exact order');
      assert.equal(Buffer.from(auth, 'base64url')[32] & 4, 4, 'the person was verified');
      const grants = unshared().filter(row => pick === 'all' ? row[5] : row[0] === pick).map(([sid]) => [sid, revision]);
      for (const [sid] of grants) shared.add(sid);
      return { value: { grants } };
    }
    return { value: { removed: body.args.grants.filter(([sid]) => shared.delete(sid)).length } };
  }
  const connect = () => workstation(t, live, [...shared], 'state.active', { workspaceId: 'ws-live', shareRevision: revision },
    undefined, undefined, 0, undefined, async body => {
      const reply = await answer(body);
      if (!state.lose || body.op === 'check' || body.op === 'begin') return reply;
      // It did what it was asked, and its link breaks before the answer.
      state.lose = false;
      desk.drop();
      return undefined;
    });
  let desk: Awaited<ReturnType<typeof workstation>> = await connect();
  const panel = page.locator('.remote-phone');
  const say = (key: MessageKey, values: Record<string, string | number> = {}) => messages[key][lang].replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
  return {
    ...browser, asked, state, panel, say,
    shares: () => desk.list([...shared]),
    /** The page has seen it leave, and says so until it comes back. */
    async returns() {
      const gone = page.locator('.st-empty-state__message').getByText(say('workstation.gone'), { exact: true });
      await gone.waitFor({ state: 'attached', timeout: 5_000 });
      desk = await connect();
      await gone.waitFor({ state: 'detached', timeout: 5_000 });
    },
    /** These words are on screen. Nothing goes past its side, and there is one main action at most. */
    async reads(key: MessageKey, values?: Record<string, string | number>) {
      await panel.getByText(say(key, values), { exact: true }).waitFor({ timeout: 5_000 });
      await page.screenshot({ path: `/shots/remote-pane-share-${lang}-${key.slice(6)}.png`, animations: 'disabled' });
      assert.deepEqual(await panel.evaluate(node => [
        document.documentElement.scrollWidth <= innerWidth,
        [...node.querySelectorAll('*')].filter(part => part.getBoundingClientRect().right > innerWidth + 1).map(part => part.textContent),
        node.querySelectorAll('.st-button--primary').length,
        [...node.querySelectorAll('button')].filter(part => part.getBoundingClientRect().height < 44).map(part => part.textContent),
      ]), [true, [], 1, []], key);
    },
    tap: (key: MessageKey, values?: Record<string, string>) => panel.getByRole('button', { name: say(key, values), exact: true }).tap({ timeout: 5_000 }),
    /** The workstation has taken the key. */
    async authorized() {
      for (const until = Date.now() + 5_000; !state.fingerprint && Date.now() < until;) await page.waitForTimeout(20);
      assert.notEqual(state.fingerprint, '');
    },
    /** How many times the key has signed. */
    signed: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials[0].signCount,
    /** The person closes the verification, until `again`. */
    refuses: (how: 'create' | 'get') => page.evaluate(name => {
      Object.defineProperty(navigator.credentials, name, { configurable: true, value: async () => { throw new DOMException('closed', 'NotAllowedError'); } });
    }, how),
    again: (how: 'create' | 'get') => page.evaluate(name => { Reflect.deleteProperty(navigator.credentials, name); }, how),
    async enters(value: string) {
      await panel.getByLabel(say('enrol.code'), { exact: true }).fill(value);
      await panel.getByRole('button', { name: say('phone.codeForm.action'), exact: true }).tap();
    },
  };
}

for (const lang of ['fr', 'en'] as const) {
  test(`should authorize a phone, share every session, undo, share one and stop it, ${lang}`, async t => {
    const site = await phone(t, lang);
    const { page, asked, state, reads, tap, say } = site;
    await reads('phone.noKeyEmpty');
    await tap('phone.noKeyEmpty.action');
    await reads('phone.codeForm');
    await site.enters('ABCDEFGHJK');
    await reads('phone.code');
    await tap('phone.code.action');
    await site.enters('abcde-fgh23');
    await reads('phone.create');
    await tap('phone.create.action');
    await site.authorized();
    await reads('phone.allowed', { f: state.fingerprint });
    await tap('phone.allowed.action');
    await reads('phone.list', { n: 3, m: 2 });
    for (const [key, values] of [['phone.disclosure', {}], ['phone.counts', { k: 1, e: 2, o: 3 }], ['phone.separate', {}],
      ['phone.conversation', { name: 'Menu review', tool: 'claude' }], ['phone.terminal', { name: rows[1][6], tool: 'Terminal' }]] as const) {
      assert.equal(await site.panel.getByText(say(key, values), { exact: true }).count(), 1, key);
    }

    await tap('phone.list.action');
    await reads('phone.success', { n: 2 });
    site.shares();
    await page.getByRole('button', { name: /^Work in n/ }).first().waitFor({ timeout: 5_000 });
    await reads('phone.success', { n: 2 });
    assert.equal(await page.locator('#conversation').isVisible(), false, 'no session opens over the way back');
    const signed = await site.signed();
    await tap('phone.success.action');
    await reads('phone.withdrawn', { n: 2 });
    assert.deepEqual(asked.at(-1), { op: 'undo', args: { grants: [[review, revision], [build, revision]] } });
    site.shares();
    await reads('phone.withdrawn', { n: 2 });
    await tap('phone.withdrawn.action');
    await reads('phone.returning');

    await tap('phone.returning.action');
    await reads('phone.list', { n: 3, m: 2 });
    await tap('phone.shareName', { name: 'Private notes' });
    await reads('phone.oneShared');
    site.shares();
    await page.getByRole('button', { name: /^Work in n/ }).tap({ timeout: 5_000 });
    const main = page.locator('#main-panel');
    await main.getByRole('button', { name: say('phone.shared.action'), exact: true }).tap();
    await main.getByText(say('phone.confirmStop'), { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: `/shots/remote-pane-share-${lang}-confirm.png`, animations: 'disabled' });
    await main.getByRole('button', { name: say('confirmation.confirm'), exact: true }).tap();
    await reads('phone.withdrawn', { n: 1 });
    assert.deepEqual(asked.at(-1), { op: 'undo', args: { grants: [[notes, revision]] } });
    site.shares();
    await reads('phone.withdrawn', { n: 1 });
    assert.equal(await site.signed(), signed + 1, 'the second share alone asked for the key again');
  });

  test(`should find its way after a refusal, a lost answer and a sign-out, ${lang}`, async t => {
    const site = await phone(t, lang);
    const { page, context, origin, asked, state, reads, tap } = site;
    await tap('phone.noKeyEmpty.action');
    await site.enters(code);
    await site.refuses('create');
    await tap('phone.create.action');
    await reads('phone.cancelled');
    await tap('phone.openBrowser');
    await reads('phone.browser');
    assert.equal(await site.panel.locator('pre').innerText(), origin + '/');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await tap('phone.browser.action');
    await page.waitForFunction(async address => await navigator.clipboard.readText() === address, origin + '/', { timeout: 2_000 });
    await tap('phone.cancelled.action');
    await reads('phone.noKeyEmpty');

    await site.again('create');
    await tap('phone.noKeyEmpty.action');
    await site.enters(code);
    state.lose = true;
    await tap('phone.create.action');
    await site.returns();
    await reads('phone.uncertainKey');
    await tap('phone.uncertainKey.action');
    await reads('phone.registered', { f: state.fingerprint });
    await tap('phone.registered.action');
    await tap('phone.returning.action');
    await reads('phone.list', { n: 3, m: 2 });

    await site.refuses('get');
    await tap('phone.list.action');
    await reads('phone.cancelled');
    assert.equal(asked.some(({ op }) => op === 'share'), false, 'nothing is asked without the verification');
    await site.again('get');
    await tap('phone.cancelled.action');
    await reads('phone.list', { n: 3, m: 2 });
    state.lose = true;
    await tap('phone.list.action');
    await site.returns();
    await reads('phone.uncertain');
    await tap('phone.uncertain.action');
    // What is left goes one at a time: there is no group.
    await reads('phone.individual', { n: 1, m: 0 });
    assert.equal(await site.panel.getByText(site.say('phone.separate'), { exact: true }).count(), 1);
    assert.equal(asked.filter(({ op }) => op === 'share').length, 1, 'never sent a second time');

    await page.getByRole('button', { name: 'Menu', exact: true }).tap();
    await page.getByRole('button', { name: site.say('account.signOut'), exact: true }).tap();
    await page.getByRole('button', { name: 'Passkey', exact: true }).waitFor();
    assert.equal(await site.panel.count(), 0);
  });
}
