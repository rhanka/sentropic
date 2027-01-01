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

function opened(lang: 'fr' | 'en', site: (op: string, node: string | null) => Promise<Response>) {
  const window = new Window({ url: 'https://preprod.remote.sent-tech.ca/' });
  window.document.documentElement.lang = lang;
  const asked: { op: string; args: object }[] = [];
  const phone = phonePanel(window.document as unknown as Document, async (_url, init) => {
    asked.push(JSON.parse(String(init!.body)));
    return site(asked.at(-1)!.op, new Headers(init?.headers).get('X-Remote-Node'));
  }, () => {});
  window.document.body.append(phone.panel as never);
  const says = () => phone.panel.querySelector('p')?.textContent;
  const main = () => [...phone.panel.querySelectorAll<HTMLButtonElement>('.st-button--primary')];
  const see = (none = true) => phone.see({ connection: 'conn_' + 'A'.repeat(22), node }, none);
  return { window, phone, asked, says, main, see, close: () => window.happyDOM.close() };
}

// Each refusal, with the words and the only main action that it leads to.
const refusals: readonly (readonly [string, string, () => Promise<Response>])[] = [
  ...Object.entries({
    bad: 'bad', large: 'large', 'signed-out': 'signed-out', login: 'signed-out', code: 'code', proof: 'cancelled', automatic: 'automatic',
    'no-key': 'noKeyEmpty', blocked: 'blocked', origin: 'blocked', 'site-ended': 'site-ended', 'pair-ended': 'pair-ended', busy: 'busy',
    expired: 'expired', changed: 'notApplied', away: 'away', unavailable: 'unavailable', 'update-workstation': 'update-workstation',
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

for (const [removed, key, expected] of [
  [1, 'phone.withdrawnPartial', 'Shares stopped · 1 of 2.'],
  [0, 'phone.withdrawnZero', 'These shares had already ended.'],
] as const) {
  test(`a withdrawal reports ${removed} of two matches and focuses the result`, async t => {
    const grants = [['n-' + '1'.repeat(32), 'A'.repeat(22)], ['n-' + '2'.repeat(32), 'A'.repeat(22)]] as const;
    const page = opened('en', op => answers({ value: op === 'undo' ? { removed } : { allowed: false } })());
    t.after(page.close);
    page.see();
    await settled();
    assert.deepEqual(await Promise.all([page.phone.withdraw(grants), page.phone.withdraw(grants)]), [true, false]);
    assert.equal(page.says(), expected);
    assert.equal(page.window.document.activeElement?.textContent, messages[key].en.replace('{n}', '1').replace('{total}', '2'));
    assert.equal(page.asked.filter(({ op }) => op === 'undo').length, 1);
  });
}

test('a malformed successful reply says the service is unavailable', async t => {
  let checks = 0;
  const page = opened('en', op => answers({ value: op === 'undo' ? { removed: '1' } : { allowed: checks++ === 0 ? 'yes' : false } })());
  t.after(page.close);
  page.see();
  await settled();
  assert.equal(page.says(), messages['phone.unavailable'].en);
  await page.phone.withdraw([['n-' + '1'.repeat(32), 'A'.repeat(22)]]);
  assert.equal(page.says(), messages['phone.unavailable'].en);
  assert.deepEqual(page.asked.map(({ op }) => op), ['check', 'check', 'undo']);
});

test('a late withdrawal for the previous workstation cannot show under the next one', async t => {
  let reply!: (value: Response) => void;
  const page = opened('en', (op, id) => op === 'undo' ? new Promise(resolve => { reply = resolve; })
    : answers({ value: id === node ? { allowed: false } : { allowed: true, fingerprint: '1'.repeat(16) } })());
  t.after(page.close);
  page.see();
  await settled();
  const stopped = page.phone.withdraw([['n-' + '1'.repeat(32), 'A'.repeat(22)]]);
  page.phone.see({ connection: 'conn_' + 'A'.repeat(22), node: '2'.repeat(32), station: 'Workshop' }, false);
  reply(await answers({ value: { removed: 1 } })());
  assert.equal(await stopped, false);
  await settled();
  assert.equal(page.says(), messages['phone.returning'].en);
  assert.equal(page.phone.panel.querySelector('.remote-phone-station')?.textContent, 'Workshop');
});

test('a kept screen returns after reconnecting to its workstation', async t => {
  const page = opened('en', answers({ value: { allowed: false } }));
  t.after(page.close);
  page.see();
  await settled();
  page.main()[0].click();
  page.phone.see(undefined, true);
  assert.equal(page.phone.visible, false);
  page.phone.see({ connection: 'conn_' + 'B'.repeat(22), node }, true);
  assert.equal(page.phone.visible, true);
  assert.equal(page.says(), messages['phone.browser'].en);
  assert.deepEqual(page.asked.map(({ op }) => op), ['check']);
});
