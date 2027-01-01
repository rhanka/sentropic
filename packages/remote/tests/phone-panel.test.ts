// The panel alone, in front of a site that answers what the test wants.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { phonePanel } from '../src/ui/catalogue/phone.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';

const node = '0123456789abcdef0123456789abcdef';
const answers = (body: object, status = 200, headers: HeadersInit = { 'Sentropic-Phone': '1' }) => async () => Response.json(body, { status, headers });
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate); };

function opened(lang: 'fr' | 'en', site: () => Promise<Response>) {
  const window = new Window({ url: 'https://preprod.remote.sent-tech.ca/' });
  window.document.documentElement.lang = lang;
  const asked: { op: string; args: object }[] = [];
  const phone = phonePanel(window.document as unknown as Document, async (_url, init) => {
    asked.push(JSON.parse(String(init!.body)));
    return site();
  }, () => {});
  window.document.body.append(phone.panel as never);
  const says = () => phone.panel.querySelector('p')?.textContent;
  const main = () => [...phone.panel.querySelectorAll<HTMLButtonElement>('.st-button--primary')];
  const see = (none = true) => phone.see({ connection: 'conn_' + 'A'.repeat(22), node }, none);
  return { phone, asked, says, main, see, close: () => window.happyDOM.close() };
}

// Each refusal, with the words and the only main action that it leads to.
const refusals: readonly (readonly [string, string, () => Promise<Response>])[] = [
  ...Object.entries({
    bad: 'bad', large: 'large', 'signed-out': 'signed-out', login: 'signed-out', code: 'code', proof: 'cancelled', automatic: 'automatic',
    'no-key': 'noKeyEmpty', blocked: 'blocked', origin: 'blocked', 'site-ended': 'site-ended', 'pair-ended': 'pair-ended', busy: 'busy',
    expired: 'expired', changed: 'changed', away: 'away', unavailable: 'unavailable', 'update-workstation': 'update-workstation',
    uncertain: 'uncertain', 'another-one': 'unavailable',
  }).map(([code, screen]) => [code, screen, answers({ code }, 503)] as const),
  ['a site that has no such route', 'update-site', answers({}, 404, {})],
  ['a site that refuses the method', 'update-site', answers({}, 405, {})],
  ['a page in place of the answer', 'update-site', async () => new Response('<!doctype html>')],
  ['a network that breaks', 'unavailable', async () => { throw new TypeError('Failed to fetch'); }],
];
for (const lang of ['fr', 'en'] as const) {
  test(`every refusal says what happened and gives one way on, ${lang}`, async () => {
    for (const [name, screen, site] of refusals) {
      const page = opened(lang, site);
      page.see();
      await settled();
      assert.equal(page.says(), messages[`phone.${screen}` as MessageKey][lang], name);
      assert.deepEqual(page.main().map(button => button.textContent), [messages[`phone.${screen}.action` as MessageKey][lang]], name);
      assert.deepEqual(page.asked, [{ op: 'check', args: {} }], name);
      await page.close();
    }
  });
}

test('a site without the connection of the phone is said to need an update, without a request', async () => {
  const page = opened('fr', answers({ value: { allowed: false } }));
  page.phone.see({ node }, true);
  await settled();
  assert.equal(page.says(), messages['phone.update-site'].fr);
  assert.deepEqual(page.asked, []);
  await page.close();
});

test('the command of the automatic start comes with the tap that asks for it', async () => {
  const page = opened('en', answers({ code: 'automatic' }, 403));
  page.see();
  await settled();
  assert.equal(page.phone.panel.querySelector('pre'), null);
  page.main()[0].click();
  assert.equal(page.phone.panel.querySelector('pre')!.textContent, 'h2a remote autostart --confirm autostart');
  assert.deepEqual(page.main().map(button => button.textContent), [messages['phone.away.action'].en]);
  await page.close();
});

test('the invitation follows the list, and a browser without access keys gets the address', async () => {
  const page = opened('fr', answers({ value: { allowed: false } }));
  page.see();
  await settled();
  assert.equal(page.says(), messages['phone.noKeyEmpty'].fr);
  page.see(false);
  assert.equal(page.says(), messages['phone.noKey'].fr);
  page.main()[0].click();
  assert.equal(page.says(), messages['phone.browser'].fr);
  assert.equal(page.phone.panel.querySelector('pre')!.textContent, 'https://preprod.remote.sent-tech.ca/');
  await page.close();
});

test('an answer that comes after the sign-out shows nothing', async () => {
  let answer = (_response: Response) => {};
  const page = opened('fr', () => new Promise(resolve => { answer = resolve; }));
  page.see();
  page.phone.clear();
  answer(Response.json({ value: { allowed: true, fingerprint: 'a'.repeat(16) } }, { headers: { 'Sentropic-Phone': '1' } }));
  await settled();
  assert.deepEqual([page.phone.panel.childNodes.length, page.phone.visible, page.phone.ready], [0, false, false]);
  await page.close();
});

test('a withdrawal asks for these exact shares, and for no key', async () => {
  const grants = [['n-' + '1'.repeat(32), 'A'.repeat(22)]] as const;
  const bodies = [{ value: { allowed: false } }, { value: { removed: 1 } }];
  const page = opened('fr', async () => answers(bodies.shift()!)());
  page.see(false);
  await settled();
  await page.phone.withdraw(grants);
  assert.deepEqual(page.asked.at(-1), { op: 'undo', args: { grants } });
  assert.equal(page.says(), messages['phone.withdrawn'].fr.replace('{n}', '1'));
  await page.close();
});
