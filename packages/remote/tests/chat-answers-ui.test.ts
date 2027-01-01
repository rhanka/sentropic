import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { localizeTexts } from '../src/ui/i18n/text.ts';
import { address, button, opened, work } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';

// The messages that the workstation, the site and this page agree on. No lane changes them alone.
const file = readFileSync(new URL('./fixtures/ANSWER-EXAMPLES.json', import.meta.url));
assert.equal(createHash('sha256').update(file).digest('hex'), 'f6f1277b31662d693d532c8fadcbf925c7c71a0910d6860c9a48df62c3a44358');
const examples = JSON.parse(String(file));
const { cards, limits, unconfirmed } = examples;
/** What a workstation says of itself: it takes no answer, or it does. */
const [never, able] = [examples.capabilities.off, examples.capabilities.on].map(({ page }: any) => page.data.data);

const YES = 'Autoriser une fois';
const NOTHING = 'Rien n’est parti.';
const SENT = 'Envoyé…';
const APPLIED = 'Réponse transmise au poste.';
const REFUSED = 'Cette demande a peut-être déjà une réponse. Vérifie sur ton poste.';
const UNCERTAIN = 'Résultat inconnu. Vérifie cette session sur ton poste.';

const told = ({ event, data }: any): ChatEvent => ({ type: event, ...data });
/** The turn of a card. The two cards of 8 KiB have a record only: the site gives the first one a handle. */
function turnOf({ page, record }: any): ChatEvent[] {
  const { turnId, data } = record.payload;
  const asked = page ? told(page) : { type: 'status', streamId: turnId, sequence: 2, data: { state: data.status, ...data.metadata, approvalId: data.metadata.requestId } } as ChatEvent;
  return [{ type: 'status', streamId: asked.streamId, sequence: 1, data: { state: 'started' } } as ChatEvent, asked];
}

/** The same card, with another word in it. */
const but = ({ page, ...card }: any, more: object) => ({ ...card, page: { ...page, data: { ...page.data, data: { ...page.data.data, ...more } } } });

/** The page in French, an hour before the requests end, on a screen where all that is drawn is in sight. */
function reading(t: TestContext, ...story: any[]) { return readingIn('fr', t, ...story); }

async function readingIn(locale: 'fr' | 'en', t: TestContext, ...story: any[]) {
  let now = 10_000;
  let date = cards.bash.page.data.data.expiresAt - 3_600_000;
  t.mock.method(Date, 'now', () => date);
  t.mock.method(performance, 'now', () => now);
  const f = await conversation(t, { locale, says: able, story: story.flatMap(turnOf), before({ root, window }) {
    root.ownerDocument.documentElement.lang = locale;
    localizeTexts(root);
    t.mock.method(window.performance, 'now', () => now);
    window.IntersectionObserver = class {
      observe: (target: unknown) => void;
      constructor(run: any) { this.observe = (target) => run([{ target, isIntersecting: true, intersectionRatio: 1, time: now }]); }
      disconnect() {}
    } as any;
  } });
  const text = (selector: string) => [...f.root.querySelectorAll(selector)].map((node) => node.textContent);
  const fire = (name: string, type: string, detail = 0, on = button(f.root, name)) => {
    const event = new f.window.MouseEvent(type, { bubbles: true, cancelable: true, detail });
    Object.defineProperty(event, 'timeStamp', { value: now });
    on.dispatchEvent(event as unknown as Event);
  };
  return {
    ...f, text, fire,
    /** The buttons of the card. One in brackets does not answer. */
    buttons: () => [...f.root.querySelectorAll<HTMLButtonElement>('.st-chatRequest button')]
      .map(node => node.disabled ? '(' + node.textContent!.trim() + ')' : node.textContent!.trim()),
    said: () => text('.st-chatPermission:not(.resolved) .st-chatPermission__status, .st-chatQuestion:not(.resolved) [role=status], .st-chatQuestion [role=alert], [data-part] > p[role=status]').map(s => s!.trim()).join(' + '),
    posts: () => f.site.asked('answers'),
    take() { button(f.surfaces[0].panel, locale === 'fr' ? 'Prendre le contrôle' : 'Take control').click(); f.grant(); },
    pass(ms: number) { now += ms; },
    advance(ms: number) { date += ms; return f.wait(ms); },
    /** A finger comes down and up on one button, once the card is no longer new. */
    async tap(name: string) {
      now += limits.pageGuardMs;
      if (f.root.querySelector('.st-chatRequest summary')) {
        f.root.querySelector<HTMLElement>('.st-chatRequest summary')!.click();
        assert.equal(f.root.querySelectorAll('.st-chatRequest button').length, 0);
        return;
      }
      const option = [...f.root.querySelectorAll('label')].find(label => label.textContent?.includes(name));
      if (option) {
        option.querySelector('input')!.click();
        await f.wait();
        name = locale === 'fr' ? 'Valider' : 'Confirm';
      }
      fire(name, 'pointerdown');
      fire(name, 'click', 1);
      await f.wait();
    },
    /** Something else happens in the conversation. */
    async tell(...events: ChatEvent[]) { await f.site.tell(events); await f.wait(QUIET_MS); },
    /** The workstation says something else of itself. */
    async say(says: object) { await f.site.say(says as never); await f.wait(); },
    /** The page lost its place: the site tells the conversation again, and its last word on each answer. */
    async back(receipts: object[] = [], again = story) {
      const events = [{ type: 'status', streamId: 'view:1', sequence: 1, data: able }, ...again.flatMap(turnOf)];
      f.site.next.bootstrap = { events: events.map(({ type, ...row }) => ({ ...row, eventType: type })), receipts };
      await f.site.signal('stream_ready', { data: { resync: true } });
      await f.wait(1_000);
      await f.wait(QUIET_MS);
    },
    /** The link was cut. Another one takes its place, and the site has nothing more to tell: the page goes on from what it has. */
    async link() {
      f.site.next.bootstrap = { continued: true };
      f.socket.emit({ ...opened, chatViewRef: 'w'.repeat(32) });
      await f.wait();
      await f.wait();
    },
  };
}

for (const [locale, question, terminal, request] of [
  ['fr', 'Réponds à la question.', 'Réponds sur ton poste.', 'Réponds à la demande.'],
  ['en', 'Answer the question.', 'Answer on your workstation.', 'Answer the request.'],
] as const) test(`the composer names the open request in ${locale}`, async t => {
  const f = await readingIn(locale, t, cards.bash);
  assert.equal(f.field.placeholder, request);
  await f.tell(...turnOf(cards.question));
  assert.equal(f.field.placeholder, question);
  await f.say({ state: 'approval_offers', approvalIds: [] });
  assert.equal(f.field.placeholder, terminal);
  const explanation = f.root.ownerDocument.getElementById(f.field.getAttribute('aria-describedby')!);
  assert.equal(explanation?.textContent, terminal);
});

test('each card of the examples shows every field and its buttons', async (t) => {
  const permission = [YES, 'Refuser'];
  const { content } = JSON.parse(cards.largest.record.payload.data.metadata.target);
  const shown: Record<string, [string[], string[]]> = {
    bash: [['make test SCOPE=tests/a.test.ts', 'description: Lance les tests d’un fichier', 'timeout: 120000'], permission],
    bashThatWidens: [['dangerouslyDisableSandbox: true', 'run_in_background: true',
      'command: printf \'a\\u00a0b\' > out.txt\\r\necho "\\u00a0 📦" \\u202e# fin', 'description: Écrit un fichier'], permission],
    edit: [['replace_all: true', 'Fichier: /work/project/src/a.ts', '- const a = 1;\n+ const a = 2;\n+ const b = 3;\n'], permission],
    write: [['Fichier: /work/project/src/b.ts', 'content: export const b = 1;\n'], permission],
    webFetch: [['url: https://example.com/doc?page=2', 'prompt: Donne la version actuelle'], permission],
    question: [['Base: Quelle base pour les tests ?'], ['Valider', 'Annuler']],
    largest: [['Fichier: /work/project/big.txt', 'content: ' + content], permission],
  };
  const { root, tell, buttons, text } = await reading(t);
  for (const [name, card] of Object.entries<any>(cards)) {
    await tell(...turnOf(card));
    const args = [...root.querySelectorAll('.st-chatPermission:not(:has([data-fallback])) .st-chatPermission__desc, .argument, .st-chatQuestion legend')].map(arg => {
      if (arg.tagName === 'LEGEND') return [...arg.children].slice(0, 2).map(child => child.textContent).join(': ');
      const label = arg.querySelector('strong, .st-chatPermission__reason')?.textContent;
      const value = [...arg.querySelectorAll('code')].map(part => part.textContent!.replace(/^− /, '- ')).join('\n');
      return label ? label + ': ' + value : value;
    });
    assert.deepEqual([args, buttons()], shown[name] ?? [[], []], name);
    assert.equal(text('.st-chatRequest__actions[role=group]').length, shown[name] ? 1 : 0, name);
    assert.equal(root.querySelectorAll('.st-chatRequest input:checked').length, 0);
    if (name === 'question') {
      assert.equal(button(root, 'Annuler').getAttribute('aria-label'), 'Annuler, ne pas répondre à la question');
      assert.deepEqual(text('.st-chatQuestion__row .st-chatQuestion__stack > span:first-child'), ['PostgreSQL', 'SQLite', 'Aucune']);
      assert.deepEqual(text('.st-chatQuestion__row .st-chatQuestion__meta'), ['La même qu’en production', 'Plus rapide, moins fidèle', 'Des objets en mémoire']);
    }
    // The third one is typed in the command, as six letters: it has no mark.
    const signs = [...root.querySelectorAll('.st-chatPermission mark')].map((sign) => sign.textContent + ' = ' + sign.getAttribute('aria-label'));
    assert.deepEqual(signs, name === 'bashThatWidens' ? ['\\u00a0 = caractère invisible U+00A0', '\\r = caractère invisible U+000D', '\\u202e = caractère invisible U+202E'] : [], name);
  }
});

test('one tap sends one answer, as the examples write it, and it keeps its line once the card is gone', async (t) => {
  for (const { name, card, request, replies, receipt, resolved } of examples.answers) await t.test(name, async (t) => {
    const f = await reading(t, cards[card]);
    const { decision, answers } = request.body;
    const label = decision === 'allow-once' ? answers ? ['PostgreSQL', 'SQLite', 'Aucune'][answers[0].options[0]] : YES : card === 'question' ? 'Annuler, ne pas répondre à la question' : 'Refuser';
    f.site.next.writes.push(Response.json(replies[0].body, { status: replies[0].status }));
    await f.tap(label);
    assert.equal(f.posts().length, 0);
    assert.equal(f.socket.sent.filter(row => row.t === 'term.ctl' && row.action === 'acquire').length, 1);
    f.grant();
    await f.wait();
    assert.deepEqual([f.said(), f.buttons().filter((other) => !other!.startsWith('('))], [SENT, []], 'no second action while in flight');
    await f.tap(label);
    const [{ body, headers, pathname, query }, ...more] = f.posts();
    assert.equal(pathname, `/api/v1/chat/sessions/${encodeURIComponent(address.sid)}/answers`);
    assert.equal(query, '');
    assert.equal(headers.has('X-Remote-Locked-Offers'), false);
    assert.deepEqual([body, more], [request.body, []]);
    for (const header of ['Content-Type', 'X-Remote-Epoch', 'X-Remote-Revision']) assert.equal(headers.get(header), request.headers[header]);
    assert.equal(headers.get('X-Remote-View'), 'v'.repeat(32));
    assert.match(headers.get('Idempotency-Key')!, /^7:[\w-]{36}$/);
    await f.tell(told(receipt.page));
    assert.equal(f.said(), APPLIED);
    await f.tell(told(resolved.page));
    assert.deepEqual([f.said(), f.buttons()], [APPLIED, []]);
    assert.doesNotMatch(f.root.innerHTML, new RegExp([body.approvalId, body.argsDigest, 'ask:'].join('|')), 'what names the request stays out of the page');
  });
});

/** One call with a question of each kind. */
const several = JSON.stringify({ questions: [['Base', 'PostgreSQL', 'SQLite'], ['Suites', 'Unité', 'Écran', 'Site'], ['Nom', 'rouge', 'bleu']].map(([header, ...labels]) =>
  ({ question: header + ' ?', header, multiSelect: header === 'Suites', options: labels.map((label) => ({ label, description: 'Choix ' + label })) })) });

test('several questions leave together, once each of them has an answer of its own', async (t) => {
  const f = await reading(t, but(cards.question, { target: several }));
  f.take();
  const pick = async (label: string) => {
    [...f.root.querySelectorAll('label')].find((row) => row.textContent!.includes('Choix ' + label))!.querySelector('input')!.click();
    await f.wait();
  };
  const write = async (at: number, words: string) => {
    const field = f.root.querySelectorAll<HTMLTextAreaElement>('.st-chatQuestion textarea')[at];
    field.value = words;
    field.dispatchEvent(new f.window.Event('input', { bubbles: true }) as unknown as Event);
    await f.wait();
  };
  const lacks = (name: string) => `${name} : choisis dans la liste ou écris ta réponse, pas les deux.`;
  assert.deepEqual([f.text('.st-chatQuestion legend > span:nth-child(2)'), f.text('.st-chatQuestion fieldset > p')], [['Base ?', 'Suites ?', 'Nom ?'], ['Plusieurs choix possibles.']]);
  await pick('SQLite');
  for (const label of ['Site', 'Unité']) await pick(label);
  for (const tap of [1, 2]) { await f.tap('Valider'); assert.deepEqual([f.said(), f.posts()], [lacks('Nom'), []], 'tap ' + tap); }
  await write(2, 'Ni rouge,\nni bleu');
  await write(0, 'MariaDB');
  assert.equal(f.root.querySelectorAll('.st-chatQuestion input[type=radio]:checked').length, 0);
  await pick('SQLite');
  assert.equal(f.root.querySelector<HTMLTextAreaElement>('.st-chatQuestion textarea')!.value, 'MariaDB');
  await f.tap('Valider');
  assert.deepEqual([f.said(), f.posts()], [lacks('Base'), []], 'a choice and a text');
  await write(0, ' ');
  await f.tap('Valider');
  assert.deepEqual(f.posts().map(({ body }) => [body.decision, body.answers]),
    [['allow-once', [{ options: [1] }, { options: [0, 2] }, { options: [], words: 'Ni rouge,\nni bleu' }]]]);
  assert.equal(f.said(), SENT);
  await f.tell(told(examples.answers.find(({ card }: any) => card === 'question').receipt.page));
  assert.deepEqual([f.said(), f.text('.st-chatQuestion dd')], [APPLIED, ['SQLite', 'Unité, Site', 'Ni rouge,\nni bleu']]);
});

test('the submitted question stays disabled when the site withdraws its offer', async (t) => {
  const f = await reading(t, cards.question);
  f.take();
  await f.tap('SQLite');
  const assertSent = () => {
    assert.equal(f.said(), SENT);
    assert.deepEqual(f.buttons(), ['(Valider)', '(Annuler)']);
    assert.doesNotMatch(f.root.querySelector('.st-chatQuestion')!.textContent!, /Réponds sur ton poste\./);
    assert.equal(f.posts().length, 1);
  };
  await f.say({ state: 'approval_offers', approvalIds: [] });
  assert.equal(f.field.placeholder, SENT);
  assertSent();
  await f.back([], [but(cards.question, { approvalId: undefined })]);
  assertSent();
  const answer = examples.answers.find(({ card }: any) => card === 'question');
  await f.tell(told(answer.receipt.page));
  assert.deepEqual(f.text('.st-chatQuestion dd'), ['SQLite']);
  await f.tell(told(answer.resolved.page));
  assert.deepEqual([f.text('.st-chatQuestion'), f.posts().length], [[], 1]);
});

test('a submitted question expires during a cut and leaves its receipt', async (t) => {
  const expiresAt = cards.bash.page.data.data.expiresAt - 3_600_000 + 10_000;
  const f = await reading(t, but(cards.question, { expiresAt }));
  f.take();
  await f.tap('SQLite');
  const answer = examples.answers.find(({ card }: any) => card === 'question');
  await f.tell(told(answer.receipt.page));
  assert.equal(f.field.placeholder, APPLIED);
  await f.site.cut();
  await f.wait();
  assert.equal(f.text('.st-chatQuestion').length, 1);
  await f.advance(expiresAt - Date.now());
  assert.deepEqual([f.text('.st-chatQuestion'), f.said(), f.posts().length], [[], APPLIED, 1]);
});

test('a refused question loses its workstation instruction at expiry during a cut', async (t) => {
  const expiresAt = cards.bash.page.data.data.expiresAt - 3_600_000 + 10_000;
  const f = await reading(t, but(cards.question, { expiresAt }));
  f.take();
  f.site.next.writes.push(Response.json({ reason: 'already-claimed' }, { status: 409 }));
  await f.tap('SQLite');
  await f.site.cut();
  await f.wait();
  assert.ok(f.said().includes(REFUSED));
  assert.match(f.root.textContent!, /Réponds sur ton poste\./);
  await f.advance(expiresAt - Date.now());
  assert.deepEqual([f.text('.st-chatQuestion'), f.posts().length], [[], 1]);
  assert.doesNotMatch(f.root.textContent!, /Réponds sur ton poste\./);
});

test('a question that the workstation does not name takes the place of its tool line', async (t) => {
  for (const detail of ['input needed', 'permission prompt']) await t.test(detail, async (t) => {
    const f = await reading(t, but(cards.subAgent, { detail }));
    const { streamId, data: { displayId } } = cards.subAgent.page.data;
    assert.match(f.root.textContent!, /Le détail est sur ton poste\./);
    await f.tell({ type: 'tool_call_start', streamId, sequence: 3, data: { tool_call_id: 'call', name: 'AskUserQuestion', args: several } } as ChatEvent);
    assert.deepEqual([f.text('.argument strong'), f.text('.argument code')], [['Base', 'Suites', 'Nom'], JSON.parse(several).questions.flatMap(
      ({ question, options }: any) => [question, ...options.map(({ label, description }: any) => `• ${label} — ${description}`)])]);
    const log = f.root.querySelector('#conversation [role=log]')!;
    const said = log.textContent!;
    assert.deepEqual([' te pose une question', 'Réponds sur ton poste.', 'Le détail est sur ton poste.'].map((words) => said.split(words).length - 1), [1, 1, 0]);
    assert.deepEqual([f.buttons(), f.root.querySelectorAll('.st-chatQuestion input, .st-chatQuestion textarea').length], [[], 0]);
    assert.doesNotMatch(said, /AskUserQuestion ·/);
    await f.tell({ type: 'status', streamId, sequence: 4, data: { state: 'approval_resolved', displayId, outcome: 'cancelled' } } as ChatEvent);
    assert.equal(log.querySelector('.st-chatQuestion'), null);
    assert.match(log.textContent!, /AskUserQuestion · .*en cours/);
  });
});

const orders = <T>(all: readonly T[]): T[][] => all.length < 2 ? [[...all]] : all.flatMap((one, at) => orders(all.toSpliced(at, 1)).map((rest) => [one, ...rest]));

test('each reply and receipt, in any order, ends on the same words', async (t) => {
  const [{ replies, receipt }] = examples.answers;
  const { receipt: refused } = examples.refusedByWorkstation.find(({ card, receipt }: any) => card === 'bash' && receipt.bootstrap);
  const pending = replies[0].body;
  const { workstation, siteTimeout, lostLink } = unconfirmed;
  type Said = { reply?: object; page?: object; bootstrap?: object };
  const ends: [string, string, Said[]][] = [
    ['handed over', APPLIED, [{ reply: pending }, { page: receipt.page }, { bootstrap: receipt.bootstrap }]],
    ['handed over before the reply', APPLIED, [{ reply: replies[1].body }, { page: receipt.page }, { bootstrap: pending }]],
    ['refused', REFUSED, [{ reply: pending }, { page: refused.page }, { bootstrap: refused.bootstrap }]],
    ['without a proof', UNCERTAIN, [{ reply: pending }, { page: workstation.page }, { bootstrap: workstation.bootstrap }]],
    ['the link fell', UNCERTAIN, [{ reply: pending }, { page: siteTimeout }, { bootstrap: lostLink.bootstrap }]],
    ['without a proof, then handed over', APPLIED, [{ page: siteTimeout }, { page: receipt.page }, { bootstrap: lostLink.bootstrap }]],
  ];
  for (const [name, words, steps] of ends) for (const order of orders(steps)) await t.test(name + ': ' + order.map((step) => Object.keys(step)[0]).join(', '), async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    const { promise, resolve } = Promise.withResolvers<Response>();
    f.site.next.writes.push(promise);
    await f.tap(YES);
    assert.equal(f.said(), SENT);
    for (const { reply, page, bootstrap } of order) {
      if (reply) { resolve(Response.json(reply)); await f.wait(); }
      if (page) await f.tell(told(page));
      if (bootstrap) await f.back([bootstrap]);
    }
    assert.deepEqual([f.said(), f.buttons()], [words, words === APPLIED || words === REFUSED ? [] : ['(' + YES + ')', '(Refuser)']]);
    if (f.buttons().length) await f.tap(YES);
    assert.equal(f.posts().length, 1);
  });
});

test('the buttons come back only after retryable site replies', async (t) => {
  const after = async (t: TestContext, reply: object | number, reacquire = false) => {
    const f = await reading(t, cards.bash);
    f.take();
    const old = button(f.root, YES);
    f.site.next.writes.push(reply);
    await f.tap(YES);
    const said = f.said();
    if (f.buttons().some(label => label === YES || label === `(${YES})`)) await f.tap(YES);
    else f.fire(YES, 'click', 0, old);
    if (reacquire) {
      assert.equal(f.posts().length, 1, 'a fresh epoch is required');
      f.socket.emit({ ...address, t: 'term.ctl.state', state: 'released', epoch: 7 });
      f.socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 8 });
      await f.wait();
    }
    return { ...f, first: said };
  };
  const open: string[] = [];
  for (const { name, reply, button: end } of examples.refusedBySite) await t.test(name, async (t) => {
    const { reason } = reply.body;
    const response = Response.json(reply.body, { status: reply.status });
    if (reason === 'stale-request' || reason === 'already-claimed') {
      const f = await reading(t, cards.bash);
      f.take();
      const old = button(f.root, YES);
      f.site.next.writes.push(response);
      await f.tap(YES);
      assert.deepEqual([f.said(), f.buttons(), f.posts().length], [REFUSED, [], 1]);
      f.fire(YES, 'click', 0, old);
      await f.say({ state: 'approval_offers', approvalIds: [] });
      assert.deepEqual([f.said(), f.buttons(), f.posts().length], [REFUSED, [], 1]);
      await f.tell(told(examples.answers[0].resolved.page));
      assert.deepEqual([f.text('.st-chatPermission'), f.posts().length], [[], 1]);
      return;
    }
    const f = await after(t, response, reason === 'reacquire-control');
    // The frozen example labels the older UI. Remote now allows a new tap after this refusal.
    const answerable = end === 'back' || (reply.status === 503 && reason === 'unavailable');
    if (answerable) open.push(reason);
    if (reply.status === 503 && reason === 'unavailable') {
      assert.equal(f.first, 'Pas envoyé. Réessaie dans un instant.');
      assert.deepEqual(f.posts().map(({ body }) => body.approvalId), Array(2).fill(cards.bash.page.data.data.approvalId));
    } else {
      assert.equal(f.first.startsWith(end === 'back' ? NOTHING : REFUSED), true, f.first);
    }
    assert.equal(f.posts().length, answerable ? 2 : 1);
    assert.equal(new Set(f.posts().map(({ headers }) => headers.get('Idempotency-Key'))).size, f.posts().length, 'another tap is another answer');
  });
  assert.deepEqual(open, ['not-controller', 'reacquire-control', 'not-ready', 'unavailable']);
  await t.test('409 unavailable stays terminal', async (t) => {
    const f = await after(t, Response.json({ reason: 'unavailable' }, { status: 409 }));
    assert.deepEqual([f.first, f.posts().length], [REFUSED, 1]);
  });
  await t.test('a marked guard refusal keeps the card answerable without sending again by itself', async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    f.site.next.writes.push(Response.json({ reason: 'unavailable' }, { status: 503, headers: { 'Retry-After': '2' } }));
    await f.tap(YES);
    await f.wait(2_000);
    assert.deepEqual([f.said(), f.buttons(), f.posts().length], ['Pas envoyé. Réessaie dans un instant.', [YES, 'Refuser'], 1]);
    await f.tap(YES);
    assert.equal(f.posts().length, 2);
  });
  for (const { name, card, receipt } of examples.refusedByWorkstation) await t.test(name, async (t) => {
    const f = await reading(t, cards[card]);
    f.take();
    const choice = card === 'question' ? 'SQLite' : YES;
    await f.tap(choice);
    const old = button(f.root, card === 'question' ? 'Valider' : choice);
    await f.tell(told(receipt.page));
    assert.deepEqual([f.said(), f.buttons()], [REFUSED, []]);
    assert.ok(f.text('.st-chatPermission__desc code, .argument, .st-chatQuestion pre').length);
    f.fire(choice, 'click', 0, old);
    assert.equal(f.posts().length, 1);
  });
  const cut = { then: (_: unknown, fail: (error: Error) => void) => fail(new Error('cut')) };
  for (const reply of [500, 413, Response.json({}, { status: 409 }), Response.json(null, { status: 503 }), new Response(null, { status: 503 }), cut]) await t.test('without a reason', async (t) => {
    const f = await after(t, reply);
    assert.deepEqual([f.first, f.posts().length], [UNCERTAIN, 1]);
  });
  const noWay = [404, 400, new Response('Not found', { status: 404 }), new Response('<p>Bad request</p>', { status: 400 }), Response.json({}, { status: 404 }), Response.json({ error: 'invalid' }, { status: 400 })];
  for (const reply of noWay) await t.test('the site has no way for it, or cannot read it', async (t) => {
    const f = await after(t, reply);
    assert.deepEqual([f.first, f.buttons(), f.posts().length], [REFUSED, [], 1]);
  });
  await t.test('nothing comes back', async (t) => {
    const f = await after(t, new Promise<Response>(() => {}));
    assert.equal(f.first, SENT);
    await f.wait(limits.siteWaitMs);
    assert.deepEqual([f.said(), f.posts().length], [UNCERTAIN, 1]);
  });
});

test('a new card takes no press, nor one that began before it or on what was there before', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  f.pass(limits.pageGuardMs);
  await f.tell(...turnOf(cards.edit));
  for (const [down, up] of [['pointerdown', 1], ['keydown', 0]] as const) {
    f.pass(10);
    f.fire(YES, down);
    f.fire(YES, 'click', up);
  }
  f.pass(240);
  f.fire(YES, 'pointerdown');
  f.pass(640);
  f.fire(YES, 'click', 1);
  f.fire(YES, 'click', 1);
  await f.wait();
  assert.deepEqual([f.posts(), f.said()], [[], ''], 'pressed at 260 ms and released at 900, then a finger that began elsewhere');
  f.fire(YES, 'click');
  await f.wait();
  assert.deepEqual(f.posts().map(({ body }) => body.approvalId), [cards.edit.page.data.data.approvalId], 'a screen reader taps without a finger');
});

test('nothing leaves for a card that is not there any more, nor after control was refused', async (t) => {
  const { data } = examples.answers[0].resolved.page;
  const ways: Record<string, (f: Awaited<ReturnType<typeof reading>>) => unknown> = {
    'another card takes its place': (f) => f.tell(...turnOf(cards.edit)),
    'it is over': (f) => f.tell({ type: 'status', ...data }),
    'the page is inert': (f) => f.root.setAttribute('inert', ''),
    'the conversation is hidden': (f) => f.root.querySelector<HTMLElement>('#conversation')!.hidden = true,
    'control is refused': (f) => f.socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-held' }),
    'the link falls': (f) => f.site.cut(),
    'another link takes its place': (f) => f.link(),
    'the card goes and comes back': (f) => f.back(),
    'the workstation takes no answer any more': (f) => f.say(never),
  };
  for (const [name, happens] of Object.entries(ways)) await t.test(name, async (t) => {
    const f = await reading(t, cards.bash);
    await f.tap(YES);
    assert.deepEqual([f.said(), f.buttons()], ['Demande de contrôle…', ['(' + YES + ')', '(Refuser)']]);
    await happens(f);
    await f.wait();
    f.grant();
    await f.wait(250);
    assert.deepEqual([f.posts(), f.said()], [[], NOTHING]);
  });
});

/** What the terminal has to catch up, and the next record of its program. */
const delays: Record<string, (f: Awaited<ReturnType<typeof reading>>) => number> = {
  'the workstation refused a key'(f) {
    f.surfaces[0].panel.hidden = false;
    f.surfaces[0].callbacks.key('l');
    f.surfaces[0].panel.hidden = true;
    f.socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'refused', reason: 'channel-not-ready' });
    return 1;
  },
  'its whole screen comes after a cut'(f) {
    f.socket.emit({ ...opened, chatViewRef: 'v'.repeat(32), gap: true, latestSeq: 9 });
    f.socket.emit({ ...address, t: 'term.in.synced', epoch: 7, syncedThroughInSeq: 0, evicted: false });
    return 9;
  },
};
for (const [why, happens] of Object.entries(delays)) test(`an answer given while the terminal catches up, as ${why}, does not leave, then or later, and says what to wait for`, async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  const seq = happens(f);
  await f.wait();
  await f.tap(YES);
  const now = [f.said(), f.buttons()];
  f.socket.emit({ ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: 'eA==' });
  await f.wait(250);
  assert.deepEqual(f.posts(), []);
  assert.deepEqual(now, [NOTHING + ' Attends que le poste rattrape son retard.', [YES, 'Refuser']]);
});

test('a session that takes no answer from here shows its request without a button, and says once where to answer', async (t) => {
  const f = await reading(t, cards.bash);
  assert.deepEqual(f.buttons(), [YES, 'Refuser']);
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, canAnswer: false }] });
  await f.wait();
  assert.deepEqual(f.buttons(), []);
  assert.equal(f.root.querySelector('#conversation [role=log]')!.textContent!.split('Réponds sur ton poste.').length, 2);
  assert.equal(f.field.readOnly, true);
  assert.equal(f.root.querySelector<HTMLButtonElement>('.chat-composer-stop-button')!.disabled, false);
});

for (const [cliHost, row, buttons] of [
  ['claude', {}, 2], ['claude', { canAnswer: false }, 2], ['claude', { canRead: false }, 2], ['claude', { canRead: false, canAnswer: false, canSend: false }, 2],
  ...['codex', 'vibe', 'muse'].flatMap((tool) => [[tool, {}, 0], [tool, { canRead: true }, 0], [tool, { canAnswer: true }, 2]] as const),
] as const) {
  test(`${cliHost} ${JSON.stringify(row)}: ${buttons} buttons to answer from here`, async (t) => {
    const f = await reading(t, cards.bash);
    f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, cliHost, ...row }] });
    await f.wait();
    assert.equal(f.buttons().length, buttons);
    const stop = [...f.root.querySelectorAll<HTMLButtonElement>('.chat-composer-stop-button')];
    if (cliHost === 'claude') assert.deepEqual(stop.map(({ disabled }) => disabled), [false], 'its stop stays');
    if (cliHost !== 'claude' && 'canRead' in row) assert.equal(stop.length, 0);
  });
}

test('a card has its buttons only while the workstation says that it takes an answer, and with a whole handle', async (t) => {
  const { completePermissionContext, permissionResponse, ...unsaid } = able;
  const drawn = (f: Awaited<ReturnType<typeof reading>>) => f.root.querySelector('.st-chatPermission')!.outerHTML.replaceAll(/st-chatPermission-c\d+/g, 'id');
  let bare = '';
  await t.test('no handle: the card that is answered in the terminal', async (t) => {
    const f = await reading(t, but(cards.bash, { approvalId: undefined }));
    assert.deepEqual(f.buttons(), []);
    assert.match(f.root.textContent!, /Réponds sur ton poste\./);
    assert.doesNotMatch(f.root.textContent!, /Voir les autres choix|Afficher le poste/);
    bare = drawn(f);
  });
  for (const more of [{ approvalId: '' }, { argsDigest: '' }]) await t.test('half a handle', async (t) => assert.equal(drawn(await reading(t, but(cards.bash, more))), bare));
  const words = { 'neither': never, 'whole requests only': { ...never, completePermissionContext }, 'answers only': { ...never, permissionResponse }, 'not a word of them': unsaid, 'another word': { ...able, permissionResponse: 'available' } };
  for (const [name, says] of Object.entries(words)) await t.test(name, async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    f.pass(limits.pageGuardMs);
    const yes = button(f.root, YES);
    await f.site.say(says);
    f.fire(YES, 'pointerdown', 0, yes);
    f.fire(YES, 'click', 1, yes);
    await f.wait();
    assert.deepEqual([drawn(f), f.posts()], [bare, []], 'also for a finger that was on its way');
    await f.say({ ...able, revision: 5 });
    await f.tap(YES);
    assert.deepEqual(f.posts().map(({ headers }) => headers.get('X-Remote-Revision')), ['5'], 'and they come back with its word');
  });
});

test('nothing counts that was told to a former link: neither the word of the workstation, nor a handle', async (t) => {
  const f = await reading(t, cards.bash);
  assert.deepEqual(f.buttons(), [YES, 'Refuser']);
  await f.link();
  assert.deepEqual(f.buttons(), [], 'the card is on screen, and nobody says that it can be answered');
  await f.say({ ...able, revision: 4 });
  assert.deepEqual(f.buttons(), [], 'the site forgot its handle');
  await f.tell(...turnOf(cards.bash));
  assert.deepEqual(f.buttons(), [YES, 'Refuser'], 'until it gives it again, also with the same words');
  await f.back([], [but(cards.bash, { approvalId: 'x'.repeat(32) })]);
  assert.deepEqual(f.buttons(), [YES, 'Refuser']);
  await f.back([], [but(cards.bash, { approvalId: 'x'.repeat(32) })]);
  assert.deepEqual(f.buttons(), [YES, 'Refuser'], 'the same words, told again to the same link');
});

test('a request that is told again keeps no word of the card that was tapped', async (t) => {
  const [{ receipt, resolved }] = examples.answers;
  for (const [name, more] of [['with another handle', { approvalId: 'x'.repeat(32) }], ['without a handle', { approvalId: undefined }]] as const) await t.test(name, async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    await f.tap(YES);
    await f.tell(told(receipt.page));
    assert.equal(f.said(), APPLIED);
    await f.back([receipt.bootstrap], [but(cards.bash, more)]);
    assert.deepEqual([f.said(), f.buttons()], ['', more.approvalId ? [YES, 'Refuser'] : []]);
    await f.tell(told(resolved.page));
    assert.deepEqual(f.text('.st-chatPermission'), [], 'also once it is over');
  });
});

test('after a cut the page is never offered its answer again, and a request that still waits is answered once', async (t) => {
  const [{ receipt }] = examples.answers;
  await t.test('the same view comes back: the proof still reaches the card', async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    await f.tap(YES);
    assert.equal(f.said(), SENT);
    await f.link();
    const live = () => f.buttons().filter((name) => !name!.startsWith('('));
    assert.deepEqual(live(), [], 'no button answers the card any more');
    await f.tell(told(receipt.page));
    assert.deepEqual([f.said(), live(), f.posts().length], [APPLIED, [], 1]);
  });
  await t.test('the conversation is told again: the answered card comes back without a handle', async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    await f.tap(YES);
    await f.back([unconfirmed.lostLink.bootstrap], [but(cards.bash, { approvalId: undefined })]);
    assert.deepEqual([f.buttons(), f.posts().length], [[], 1]);
    assert.ok(f.text('[slot=status]').includes(UNCERTAIN));
  });
  await t.test('offline past parking: unknown stays separate from a reread without a receipt', async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    await f.tap(YES);
    await f.wait(limits.siteWaitMs + 1);
    await f.back([], [but(cards.bash, { approvalId: undefined })]);
    assert.ok(f.text('[slot=status]').includes(UNCERTAIN));
    assert.deepEqual([f.said(), f.buttons(), f.posts().length], ['', [], 1]);
    await f.tell(told(receipt.page));
    assert.equal(f.text('[slot=status]').includes(UNCERTAIN), false);
    assert.equal(f.said(), '', 'proof never attaches to the new card');
  });
  await t.test('a fresh watch without the original receipt leaves the result unknown', async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    await f.tap(YES);
    await f.link();
    const retold = but(cards.bash, { approvalId: undefined, displayId: 'ask:1798135200000:9101' });
    const events = [{ type: 'status', streamId: 'view:new', sequence: 1, data: able }, ...turnOf(retold)];
    f.site.next.bootstrap = { events: events.map(({ type, ...row }) => ({ ...row, eventType: type })) };
    await f.site.signal('stream_ready', { data: { resync: true } });
    await f.wait(1_000);
    await f.wait(limits.siteWaitMs);
    assert.ok(f.text('[slot=status]').includes(UNCERTAIN));
    assert.deepEqual([f.said(), f.buttons(), f.posts().length], ['', [], 1]);
  });
  await t.test('the conversation is told again: the card that waits comes back with a new handle, answered once', async (t) => {
    const f = await reading(t, cards.bash);
    f.take();
    await f.back([], [but(cards.bash, { approvalId: 'n'.repeat(32) })]);
    assert.deepEqual(f.buttons(), [YES, 'Refuser']);
    await f.tap(YES);
    assert.deepEqual(f.buttons(), ['(' + YES + ')', '(Refuser)'], 'once tapped, the card is locked');
    await f.tap(YES);
    assert.deepEqual(f.posts().map(({ body }) => body.approvalId), ['n'.repeat(32)]);
  });
});

test('a live offer update withdraws the old controls and rereads a fresh handle on rollback', async t => {
  const f = await reading(t, cards.bash);
  f.take();
  await f.say({ state: 'approval_offers', approvalIds: [] });
  assert.deepEqual(f.buttons(), []);
  const approvalId = 'x'.repeat(32);
  const events = [{ type: 'status', streamId: 'view:1', sequence: 1, data: able },
    ...turnOf(but(cards.bash, { approvalId }))];
  f.site.next.bootstrap = { events: events.map(({ type, ...row }) => ({ ...row, eventType: type })) };
  await f.say({ state: 'approval_offers', approvalIds: [approvalId] });
  await f.wait(1000);
  await f.wait(QUIET_MS);
  await f.tap(YES);
  assert.deepEqual(f.posts().map(post => post.body.approvalId), [approvalId]);
});

test('a refused card keeps its details through a cut, a reread and a rollback', async t => {
  const f = await reading(t, cards.bash);
  f.take();
  const args = f.text('.st-chatPermission__desc code, .argument, .st-chatQuestion pre');
  assert.ok(args.some(text => text?.includes('make test')));
  f.site.next.writes.push(Response.json({ reason: 'already-claimed' }, { status: 409 }));
  await f.tap(YES);
  const check = () => {
    assert.deepEqual([f.said(), f.buttons(), f.text('.st-chatPermission__desc code, .argument, .st-chatQuestion pre')], [REFUSED, [], args]);
    assert.deepEqual(f.text('.st-chatPermission__reason'), [cards.bash.page.data.data.detail]);
  };
  check();
  await f.site.cut();
  await f.wait();
  check();
  await f.wait(250);
  await f.back([], [but(cards.bash, { approvalId: undefined })]);
  check();
  const fresh = 'x'.repeat(32);
  const events = [{ type: 'status', streamId: 'view:1', sequence: 1, data: able }, ...turnOf(but(cards.bash, { approvalId: fresh }))];
  f.site.next.bootstrap = { events: events.map(({ type, ...row }) => ({ ...row, eventType: type })) };
  await f.site.say({ state: 'approval_offers', approvalIds: [fresh] });
  await f.wait();
  check();
  await f.wait(2_000);
  check();
  await f.wait(QUIET_MS);
  assert.deepEqual([f.said(), f.buttons()], ['', [YES, 'Refuser']]);
  await f.tap(YES);
  assert.deepEqual(f.posts().map(post => post.body.approvalId), [cards.bash.page.data.data.approvalId, fresh]);
});

for (const post of ['untouched', 'in flight', 'lost']) test(`rollback reuses a card with its ${post} answer state`, async t => {
  const f = await reading(t, cards.bash);
  f.take();
  const { approvalId } = cards.bash.page.data.data;
  const reply = Promise.withResolvers<Response>();
  if (post !== 'untouched') {
    f.site.next.writes.push(reply.promise);
    await f.tap(YES);
    assert.equal(f.said(), SENT);
  }
  await f.say({ state: 'approval_offers', approvalIds: [] });
  assert.deepEqual(f.buttons(), []);
  if (post === 'lost') {
    reply.reject(new Error('lost POST'));
    await f.wait();
    assert.equal(f.said(), UNCERTAIN);
  }
  await f.say({ state: 'approval_offers', approvalIds: [approvalId] });
  await f.wait(250);
  assert.equal(f.site.asked('bootstrap').length, 1, 'a known card needs no reread');
  if (post === 'untouched') assert.deepEqual(f.buttons(), [YES, 'Refuser']);
  else if (post === 'lost') {
    assert.equal(f.said(), UNCERTAIN);
    assert.deepEqual(f.buttons().filter(name => !name?.startsWith('(')), []);
  } else {
    assert.equal(f.said(), SENT);
    reply.resolve(Response.json({ approvalId, disposition: 'pending' }, { status: 202 }));
    await f.tell(told(examples.answers[0].receipt.page));
    assert.equal(f.said(), APPLIED);
    return;
  }
  await f.tap(YES);
  assert.deepEqual(f.posts().map(post => post.body.approvalId), [approvalId]);
});

for (const rereading of [false, true]) test(`an untouched card expires while ${rereading ? 'rereading' : 'offline'}`, async t => {
  const expiresAt = cards.bash.page.data.data.expiresAt - 3_600_000 + (rereading ? 300 : 100);
  const f = await reading(t, but(cards.bash, { expiresAt }));
  assert.deepEqual(f.buttons(), [YES, 'Refuser']);
  if (rereading) {
    const events = [{ type: 'status', streamId: 'view:1', sequence: 1, data: able },
      ...turnOf(but(cards.bash, { expiresAt, approvalId: 'x'.repeat(32) }))];
    f.site.next.bootstrap = { events: events.map(({ type, ...row }) => ({ ...row, eventType: type })) };
    await f.site.signal('stream_ready', { data: { resync: true } });
    await f.wait();
    await f.advance(250);
    assert.equal(f.site.asked('bootstrap').length, 2);
  } else {
    await f.site.cut();
    await f.wait();
  }
  assert.deepEqual(f.buttons(), []);
  await f.advance(rereading ? 49 : 99);
  assert.deepEqual(f.buttons(), []);
  await f.advance(1);
  assert.deepEqual([f.buttons(), f.text('.st-chatPermission')], [[], []]);
});

test('an unavailable feed clears an open card immediately', async t => {
  const f = await reading(t, cards.bash);
  assert.deepEqual(f.buttons(), [YES, 'Refuser']);
  await f.say({ ...able, structuredDeltas: 'unavailable' });
  assert.deepEqual([f.buttons(), f.text('.st-chatPermission')], [[], []]);
  await f.site.cut();
  await f.wait();
  assert.deepEqual([f.buttons(), f.text('.st-chatPermission')], [[], []]);
});

test('English uses the same neutral text for site and workstation refusals', async t => {
  for (const refusal of ['already-claimed', 'stale-request', 'workstation']) await t.test(refusal, async t => {
    const f = await readingIn('en', t, cards.bash);
    f.take();
    await f.say(able);
    if (refusal !== 'workstation') f.site.next.writes.push(Response.json({ reason: refusal }, { status: 409 }));
    await f.tap('Allow once');
    if (refusal === 'workstation') {
      const { receipt } = examples.refusedByWorkstation.find(({ card }: any) => card === 'bash');
      await f.tell(told(receipt.page));
    }
    assert.deepEqual([f.said(), f.buttons()], ['This request may already have an answer. Check on your workstation.', []]);
  });
});

test('English distinguishes delivery from an unknown result', async t => {
  for (const delivered of [false, true]) await t.test(delivered ? 'delivered' : 'unknown', async t => {
    const f = await readingIn('en', t, cards.bash);
    f.take();
    await f.say(able);
    await f.tap('Allow once');
    await f.tell(told(delivered ? examples.answers[0].receipt.page : unconfirmed.workstation.page));
    assert.equal(f.said(), delivered ? 'Answer delivered to your workstation.' : 'Result unknown. Check this session on your workstation.');
    assert.equal(f.posts().length, 1);
  });
});

test('a replacement or turn end removes a refused card', async t => {
  for (const ends of [false, true]) await t.test(ends ? 'turn end' : 'replacement', async t => {
    const f = await reading(t, cards.bash);
    f.take();
    f.site.next.writes.push(Response.json({ reason: 'stale-request' }, { status: 409 }));
    await f.tap(YES);
    const event = turnOf(but(cards.bash, { approvalId: 'x'.repeat(32) })).at(-1)!;
    await f.tell({ ...event, sequence: event.sequence + 1,
      ...(ends ? { type: 'done', data: { finishReason: 'stop' } } : {}) });
    assert.deepEqual([f.said(), f.buttons()], ['', ends ? [] : [YES, 'Refuser']]);
    assert.equal(f.text('.st-chatPermission').length, ends ? 0 : 1);
  });
});

test('two taps before the page draws again send one answer, and a key that is held down none', async (t) => {
  for (const control of [true, false]) await t.test(control ? 'with control' : 'before control comes', async (t) => {
    const f = await reading(t, cards.bash);
    if (control) f.take();
    f.pass(limits.pageGuardMs);
    button(f.root, YES).dispatchEvent(new f.window.KeyboardEvent('keydown', { bubbles: true, repeat: true }) as unknown as Event);
    f.fire(YES, 'click');
    await f.wait();
    assert.deepEqual([f.posts(), f.said()], [[], '']);
    for (const name of [YES, YES, 'Refuser']) { f.fire(name, 'pointerdown'); f.fire(name, 'click', 1); }
    if (!control) f.grant();
    await f.wait();
    assert.deepEqual(f.posts().map(({ body }) => body.decision), ['allow-once']);
  });
});
