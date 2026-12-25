import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { localizeTexts } from '../src/ui/i18n/text.ts';
import { address, button, opened } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';

// The messages that the workstation, the site and this page agree on. No lane changes them alone.
const file = readFileSync(new URL('./fixtures/ANSWER-EXAMPLES.json', import.meta.url));
assert.equal(createHash('sha256').update(file).digest('hex'), 'f6f1277b31662d693d532c8fadcbf925c7c71a0910d6860c9a48df62c3a44358');
const examples = JSON.parse(String(file));
const { cards, limits, unconfirmed } = examples;
/** What a workstation says of itself: it takes no answer, or it does. */
const [never, able] = [examples.capabilities.off, examples.capabilities.on].map(({ page }: any) => page.data.data);

const YES = 'Oui, cette fois';
const OTHERS = 'Autres choix dans le terminal';
const THERE = 'Répondre dans le terminal';
const NOTHING = 'Rien n’est parti.';
const SENT = 'Envoi en cours…';
const PENDING = 'En attente du poste…';
const CHECK = 'Vérifier dans le terminal';
const STALE = 'Ce choix n’est plus disponible.';
const APPLIED = 'Réponse remise à Claude.';
const REFUSED = 'Cette réponse n’a pas été transmise.';
const UNCERTAIN = 'On ne sait pas si Claude a reçu ta réponse.';

const told = ({ event, data }: any): ChatEvent => ({ type: event, ...data });
/** The turn of a card. The two cards of 8 KiB have a record only: the site gives the first one a handle. */
function turnOf({ page, record }: any): ChatEvent[] {
  const { turnId, data } = record.payload;
  const asked = page ? told(page) : { type: 'status', streamId: turnId, sequence: 2, data: { state: data.status, ...data.metadata, approvalId: data.metadata.requestId && 'm'.repeat(32) } } as ChatEvent;
  return [{ type: 'status', streamId: asked.streamId, sequence: 1, data: { state: 'started' } } as ChatEvent, asked];
}

/** The same card, with another word in it. */
const but = ({ page, ...card }: any, more: object) => ({ ...card, page: { ...page, data: { ...page.data, data: { ...page.data.data, ...more } } } });

/** The page in French, an hour before the requests end, on a screen where all that is drawn is in sight. */
async function reading(t: TestContext, ...story: any[]) {
  let now = 10_000;
  t.mock.method(Date, 'now', () => cards.bash.page.data.data.expiresAt - 3_600_000);
  t.mock.method(performance, 'now', () => now);
  const f = await conversation(t, { cliHost: 'Claude', says: able, story: story.flatMap(turnOf), before({ root, window }) {
    root.ownerDocument.documentElement.lang = 'fr';
    localizeTexts(root);
    window.IntersectionObserver = class {
      observe: (target: unknown) => void;
      constructor(run: any) { this.observe = (target) => run([{ target, isIntersecting: true, intersectionRatio: 1, time: now }]); }
      disconnect() {}
    } as any;
  } });
  const text = (selector: string) => [...f.root.querySelectorAll(selector)].map((node) => node.textContent);
  const fire = (name: string, type: string, detail = 0, on = button(f.root, name)) =>
    void on.dispatchEvent(new f.window.MouseEvent(type, { bubbles: true, detail }) as unknown as Event);
  return {
    ...f, text, fire,
    /** The buttons of the card. One in brackets does not answer. */
    buttons: () => [...f.root.querySelectorAll('.st-chatPermission button')].map((node) => node.getAttribute('aria-disabled') ? `(${node.textContent})` : node.textContent),
    said: () => text('.st-chatPermission__status').filter(Boolean).join(' + '),
    posts: () => f.site.asked('answers'),
    take() { button(f.root, 'Prendre le contrôle').click(); f.grant(); },
    pass(ms: number) { now += ms; },
    /** A finger comes down and up on one button, once the card is no longer new. */
    async tap(name: string) {
      now += limits.pageGuardMs;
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

test('each card of the examples shows every field and its buttons', async (t) => {
  const permission = [YES, 'Non', OTHERS];
  const { content } = JSON.parse(cards.largest.record.payload.data.metadata.target);
  const shown: Record<string, [string[], string[]]> = {
    bash: [['Commande: make test SCOPE=tests/a.test.ts', 'Description: Lance les tests d’un fichier', 'Délai (ms): 120000'], permission],
    bashThatWidens: [['Désactiver l’isolation: true', 'Exécuter en arrière-plan: true',
      'Commande: printf \'a\\u00a0b\' > out.txt\\r\necho "\\u00a0 📦" \\u202e# fin', 'Description: Écrit un fichier'], permission],
    edit: [['Tout remplacer: true', 'Fichier: /work/project/src/a.ts', '- const a = 1;\n+ const a = 2;\n+ const b = 3;\n'], permission],
    write: [['Fichier: /work/project/src/b.ts', 'Contenu: export const b = 1;\n'], permission],
    webFetch: [['URL: https://example.com/doc?page=2', 'Consigne: Donne la version actuelle'], permission],
    question: [['Base: Quelle base pour les tests ?'], ['PostgreSQL', 'SQLite', 'Aucune', 'Ne pas répondre', OTHERS]],
    largest: [['Fichier: /work/project/big.txt', 'Contenu: ' + content], permission],
  };
  const { root, tell, buttons, text } = await reading(t);
  const lineOf = (line: Element) => ({ DEL: '- ', INS: '+ ' }[line.tagName] ?? '') + line.textContent;
  for (const [name, card] of Object.entries<any>(cards)) {
    await tell(...turnOf(card));
    const args = [...root.querySelectorAll('.st-chatPermission .st-chatArgument')].map((arg) => [...arg.children].map((part) =>
      part.children.length ? [...part.children].map(lineOf).join('\n') : part.textContent).join(': '));
    assert.deepEqual([args, buttons()], shown[name] ?? [[], [card.page?.data.data.toolName === 'unknown' ? 'Ouvrir le terminal' : THERE]], name);
    assert.equal(text('.st-chatPermission__actions, .st-chatPermission__status').length, shown[name] ? 2 : 0, name);
    if (name === 'question') assert.deepEqual(text('.st-chatPermission__request > p'), ['La même qu’en production', 'Plus rapide, moins fidèle', 'Des objets en mémoire']);
    // The third one is typed in the command, as six letters: it has no mark.
    const signs = [...root.querySelectorAll('.st-chatPermission [role=img]')].map((sign) => sign.textContent + ' = ' + sign.getAttribute('aria-label'));
    assert.deepEqual(signs, name === 'bashThatWidens' ? ['\\u00a0 = caractère invisible U+00A0', '\\r = caractère invisible U+000D', '\\u202e = caractère invisible U+202E'] : [], name);
  }
});

test('one tap sends one answer, as the examples write it, and it keeps its line once the card is gone', async (t) => {
  for (const { name, card, request, replies, receipt, resolved } of examples.answers) await t.test(name, async (t) => {
    const f = await reading(t, cards[card]);
    f.take();
    const { decision, answers } = request.body;
    const label = decision === 'allow-once' ? answers ? ['PostgreSQL', 'SQLite', 'Aucune'][answers[0].options[0]] : YES : card === 'question' ? 'Ne pas répondre' : 'Non';
    f.site.next.writes.push(Response.json(replies[0].body, { status: replies[0].status }));
    await f.tap(label);
    assert.deepEqual([f.said(), f.buttons().filter((other) => !other!.startsWith('('))], [PENDING, []], 'the choice is locked');
    await f.tap(label);
    const [{ body, headers }, ...more] = f.posts();
    assert.deepEqual([body, more], [request.body, []]);
    for (const header of ['Content-Type', 'X-Remote-Epoch', 'X-Remote-Revision']) assert.equal(headers.get(header), request.headers[header]);
    assert.equal(headers.get('X-Remote-View'), 'v'.repeat(32));
    assert.match(headers.get('Idempotency-Key')!, /^7:[\w-]{36}$/);
    await f.tell(told(receipt.page));
    assert.equal(f.said(), APPLIED);
    assert.deepEqual(f.text('.st-chatPermission__title'), ['Ta réponse : ' + label]);
    assert.deepEqual(f.buttons(), []);
    await f.tell(told(resolved.page));
    assert.deepEqual([f.text('.st-chatPermission'), f.buttons()], [[APPLIED], []]);
    assert.doesNotMatch(f.root.innerHTML, new RegExp([body.approvalId, body.argsDigest, 'ask:'].join('|')), 'what names the request stays out of the page');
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
    assert.deepEqual([f.said(), f.buttons()], [words, words === APPLIED ? [] : words === UNCERTAIN ? [CHECK] : ['(' + YES + ')', '(Non)', THERE]]);
    if (words === REFUSED) await f.tap(YES);
    assert.equal(f.posts().length, 1);
  });
});

test('only a definite non-send allows another tap', async (t) => {
  const after = async (t: TestContext, reply: object | number) => {
    const f = await reading(t, cards.bash);
    f.take();
    f.site.next.writes.push(reply);
    await f.tap(YES);
    const said = f.said();
    if (said !== STALE && said !== UNCERTAIN) await f.tap(YES);
    return { ...f, first: said };
  };
  const open: string[] = [];
  for (const { name, reply, button: end } of examples.refusedBySite) await t.test(name, async (t) => {
    const f = await after(t, Response.json(reply.body, { status: reply.status }));
    // The site now guarantees that this 503 passed nothing on. The pinned example predates that change.
    if (reply.status === 503 && reply.body.reason === 'unavailable') {
      assert.equal(f.first, 'Pas envoyé. Réessaie dans un instant.');
      assert.equal(f.posts().length, 2);
      assert.notEqual(f.posts()[0].headers.get('Idempotency-Key'), f.posts()[1].headers.get('Idempotency-Key'));
      return;
    }
    if (end === 'back') open.push(reply.body.reason);
    const stale = ['stale-request', 'already-claimed'].includes(reply.body.reason);
    assert.ok(f.first.startsWith(end === 'back' ? NOTHING : stale ? STALE : REFUSED), f.first);
    if (stale) assert.deepEqual(f.buttons(), ['Ouvrir le terminal']);
    assert.equal(f.posts().length, end === 'back' ? 2 : 1);
    assert.equal(new Set(f.posts().map(({ headers }) => headers.get('Idempotency-Key'))).size, f.posts().length, 'another tap is another answer');
  });
  assert.deepEqual(open, ['not-controller', 'reacquire-control', 'not-ready']);
  for (const { name, card, receipt } of examples.refusedByWorkstation) await t.test(name, async (t) => {
    const f = await reading(t, cards[card]);
    f.take();
    await f.tap(card === 'question' ? 'SQLite' : YES);
    await f.tell(told(receipt.page));
    assert.deepEqual([f.said(), f.buttons().at(-1), f.buttons().at(-2)!.startsWith('(')], [REFUSED, THERE, true]);
    if (receipt.page.data.data.reason === 'not-taken') {
      await f.tap(YES);
      assert.equal(f.posts().length, 1);
    }
  });
  const cut = { then: (_: unknown, fail: (error: Error) => void) => fail(new Error('cut')) };
  for (const reply of [500, 413, Response.json({}, { status: 409 }), Response.json(null, { status: 503 }), cut]) await t.test('without a reason', async (t) => {
    const f = await after(t, reply);
    assert.deepEqual([f.first, f.posts().length], [UNCERTAIN, 1]);
  });
  const noWay = [404, 400, new Response('Not found', { status: 404 }), new Response('<p>Bad request</p>', { status: 400 }), Response.json({}, { status: 404 }), Response.json({ error: 'invalid' }, { status: 400 })];
  for (const reply of noWay) await t.test('the site has no way for it, or cannot read it', async (t) => {
    const f = await after(t, reply);
    assert.deepEqual([f.first, f.buttons().at(-1), f.posts().length], [REFUSED, THERE, 1]);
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
    'the terminal was opened and closed': (f) => { button(f.root, 'Terminal').click(); button(f.root, 'Conversation').click(); },
    'the terminal is on screen': (f) => button(f.root, 'Terminal').click(),
    'the revision changes': (f) => f.say({ ...able, revision: 5 }),
    'control is refused': (f) => f.socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-held' }),
    'the link falls': (f) => f.site.cut(),
    'another link takes its place': (f) => f.link(),
    'the card goes and comes back': (f) => f.back(),
    'the workstation takes no answer any more': (f) => f.say(never),
  };
  for (const [name, happens] of Object.entries(ways)) await t.test(name, async (t) => {
    const f = await reading(t, cards.bash);
    await f.tap(YES);
    assert.deepEqual([f.said(), f.buttons()], ['Prise de contrôle…', ['(' + YES + ')', '(Non)']]);
    await happens(f);
    await f.wait();
    f.grant();
    await f.wait(250);
    assert.deepEqual([f.posts(), f.said()], [[], ''], 'no send was attempted, so nothing is said of one');
  });
});

test('503 unavailable waits for another tap and accepts a different answer', async t => {
  const f = await reading(t, cards.bash);
  f.take();
  f.site.next.writes.push(Response.json({ reason: 'unavailable' }, { status: 503 }));
  await f.tap(YES);
  assert.deepEqual(f.buttons(), [YES, 'Non', OTHERS]);
  f.root.ownerDocument.documentElement.lang = 'en';
  localizeTexts(f.root);
  await f.say(able);
  await f.wait();
  assert.equal(f.said(), 'Not sent. Try again in a moment.');
  assert.equal(f.posts().length, 1);
  await f.tap('No');
  assert.deepEqual(f.posts().map(({ body }) => body.decision), ['allow-once', 'deny']);
});

/** What the terminal has to catch up, and the next record of its program. */
const delays: Record<string, (f: Awaited<ReturnType<typeof reading>>) => number> = {
  'the workstation refused a key'(f) {
    button(f.root, 'Terminal').click();
    f.surfaces[0].callbacks.key('l');
    button(f.root, 'Conversation').click();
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
  assert.deepEqual(now, ['Attends que le terminal rattrape son retard.', [YES, 'Non', OTHERS]]);
});

test('a card has its buttons only while the workstation says that it takes an answer, and with a whole handle', async (t) => {
  const { completePermissionContext, permissionResponse, ...unsaid } = able;
  const drawn = (f: Awaited<ReturnType<typeof reading>>) => f.root.querySelector('.st-chatPermission')!.outerHTML;
  let bare = '';
  await t.test('no handle: the card that is answered in the terminal', async (t) => {
    const f = await reading(t, but(cards.bash, { approvalId: undefined }));
    assert.deepEqual(f.buttons(), [THERE]);
    bare = drawn(f);
  });
  for (const more of [{ approvalId: '' }, { argsDigest: '' }, { approvalId: 'short' }, { argsDigest: 'bad' }]) await t.test('half a handle', async (t) => assert.equal(drawn(await reading(t, but(cards.bash, more))), bare));
  const words = { 'missing revision': { ...able, revision: undefined }, 'invalid revision': { ...able, revision: 2.5 }, 'neither': never, 'whole requests only': { ...never, completePermissionContext }, 'answers only': { ...never, permissionResponse }, 'not a word of them': unsaid, 'another word': { ...able, permissionResponse: 'available' } };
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
  assert.deepEqual(f.buttons(), [YES, 'Non', OTHERS]);
  await f.link();
  assert.deepEqual(f.buttons(), [THERE], 'the card is on screen, and nobody says that it can be answered');
  await f.say({ ...able, revision: 4 });
  assert.deepEqual(f.buttons(), [THERE], 'the site forgot its handle');
  await f.tell(...turnOf(cards.bash));
  assert.deepEqual(f.buttons(), [YES, 'Non', OTHERS], 'until it gives it again, also with the same words');
  await f.back([], [but(cards.bash, { approvalId: 'x'.repeat(32) })]);
  assert.deepEqual(f.buttons(), [YES, 'Non', OTHERS]);
  await f.back([], [but(cards.bash, { approvalId: 'x'.repeat(32) })]);
  assert.deepEqual(f.buttons(), [YES, 'Non', OTHERS], 'the same words, told again to the same link');
});

test('a reused handle with different arguments keeps the original receipt separate and cannot submit twice', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  await f.tap(YES);
  const [{ receipt }] = examples.answers;
  await f.tell(told(receipt.page));
  await f.back([receipt.bootstrap], [but(cards.bash, { argsDigest: 'f'.repeat(64), target: JSON.stringify({ command: 'make lint' }) })]);
  assert.deepEqual(f.buttons(), [THERE]);
  assert.equal(f.said(), APPLIED);
  assert.ok(f.text('.st-chatPermission').includes(APPLIED));
  assert.equal(f.posts().length, 1);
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
    assert.deepEqual([f.said(), f.buttons()], [APPLIED, more.approvalId ? [YES, 'Non', OTHERS] : [THERE]]);
    await f.tell(told(resolved.page));
    assert.deepEqual(f.text('.st-chatPermission'), [APPLIED], 'also once it is over');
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
    for (const name of [YES, YES, 'Non']) { f.fire(name, 'pointerdown'); f.fire(name, 'click', 1); }
    if (!control) f.grant();
    await f.wait();
    assert.deepEqual(f.posts().map(({ body }) => body.decision), ['allow-once']);
  });
});

for (const cutFirst of [true, false]) test('late receipt after ' + (cutFirst ? 'cut then timeout' : 'timeout then cut'), async (t) => {
  const f = await reading(t);
  f.write('untouched draft');
  await f.tell(...turnOf(cards.bash));
  assert.ok(f.field.closest('[hidden]'));
  f.take();
  const [{ receipt, replies, resolved }] = examples.answers;
  f.site.next.writes.push(Response.json(replies[0].body, { status: 202 }));
  await f.tap(YES);
  assert.equal(f.said(), PENDING);
  if (!cutFirst) await f.wait(limits.siteWaitMs);
  await f.site.cut();
  await f.wait();
  assert.equal(f.said(), UNCERTAIN);
  await f.link();
  if (cutFirst) await f.wait(limits.siteWaitMs);
  await f.tell(told(resolved.page));
  await f.back([{ ...receipt.bootstrap, approvalId: 'z'.repeat(32) }], []);
  assert.deepEqual([f.said(), f.buttons()], [UNCERTAIN, [CHECK]]);
  assert.equal(f.field.value, 'untouched draft');
  assert.equal(f.field.closest('[hidden]'), null);
  const before = f.socket.sent.length;
  button(f.root, CHECK).click();
  await f.wait();
  assert.equal(f.socket.sent.slice(before).some(({ t }) => t === 'term.ctl'), false);
  await f.back([receipt.bootstrap], []);
  assert.deepEqual([f.said(), f.posts().length], [APPLIED, 1]);
});

test('a press cannot cross a revision even when the command and handle stay the same', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  f.pass(limits.pageGuardMs);
  f.fire(YES, 'pointerdown');
  await f.say({ ...able, revision: 7 });
  f.pass(limits.pageGuardMs);
  f.fire(YES, 'click', 1);
  await f.wait();
  assert.deepEqual(f.posts(), []);
});

test('an unrelated HTTP receipt cannot confirm another card', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  f.site.next.writes.push(Response.json({ approvalId: 'z'.repeat(32), disposition: 'applied' }));
  await f.tap(YES);
  assert.equal(f.said(), UNCERTAIN);
  await f.tell(told(examples.answers[0].receipt.page));
  assert.equal(f.said(), APPLIED);
});

test('an option keeps its selection and a single status through language changes', async (t) => {
  const f = await reading(t, cards.question);
  f.take();
  const { approvalId } = cards.question.page.data.data;
  f.site.next.writes.push(Response.json({ approvalId, disposition: 'pending' }, { status: 202 }));
  const selected = button(f.root, 'SQLite');
  selected.focus();
  await f.tap('SQLite');
  assert.equal(selected.getAttribute('aria-pressed'), 'true');
  f.root.ownerDocument.documentElement.lang = 'en';
  localizeTexts(f.root);
  await f.say(able);
  await f.wait();
  assert.equal(f.said(), 'Waiting for the workstation…');
  assert.equal(f.root.ownerDocument.activeElement === selected, true);
  assert.equal(f.root.querySelectorAll('.st-chatPermission [role=status]').length, 1);
  await f.back([{ approvalId, disposition: 'refused' }]);
  assert.equal(f.said(), 'This answer didn’t reach Claude.');
  assert.equal(f.posts().length, 1);
});

test('an ambiguous, masked or truncated request never offers a phone answer', async (t) => {
  for (const more of [{ reason: 'choices-unavailable' }, { masked: true }, { truncated: true }]) {
    await t.test(Object.keys(more)[0], async (t) => {
      const f = await reading(t, but(cards.bash, more));
      assert.deepEqual(f.buttons(), [THERE]);
    });
  }
});

test('another agent never offers a Claude answer', async (t) => {
  const f = await conversation(t, { says: able, story: turnOf(cards.bash) });
  assert.equal(f.root.querySelector('.st-chatPermission__title')?.textContent, 'The agent asks for your permission');
  assert.equal(f.root.querySelector('.st-chatPermission__actions'), null);
});

test('an unknown answer offers the computer when the terminal cannot be reached', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  f.site.next.writes.push(new Promise<Response>(() => {}));
  await f.tap(YES);
  f.socket.handlers.close();
  await f.wait();
  assert.deepEqual([f.said(), f.buttons()], [UNCERTAIN + ' Vérifie sur ton poste.', []]);
});

test('an unanswered receipt cannot block the next request or receive its proof', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  f.site.next.writes.push(500);
  await f.tap(YES);
  await f.tell(told(examples.answers[0].resolved.page), ...turnOf(cards.edit));
  const { approvalId } = cards.edit.page.data.data;
  f.site.next.writes.push(Response.json({ approvalId, disposition: 'applied' }));
  await f.tap('Non');
  assert.deepEqual(f.posts().map(({ body }) => body.decision), ['allow-once', 'deny']);
  assert.equal(f.said(), UNCERTAIN + ' + ' + APPLIED);
  await f.tell(told(examples.answers[0].receipt.page));
  assert.equal(f.said(), APPLIED + ' + ' + APPLIED);
});

test('a focused decision hands focus to the remaining status when resolved', async (t) => {
  const f = await reading(t, cards.bash);
  f.take();
  button(f.root, YES).focus();
  f.pass(limits.pageGuardMs);
  f.fire(YES, 'keydown');
  f.fire(YES, 'click');
  await f.wait();
  await f.tell(told(examples.answers[0].receipt.page), told(examples.answers[0].resolved.page));
  assert.equal(f.root.ownerDocument.activeElement === f.root.querySelector('.st-chatPermission__status'), true);
  assert.equal(f.said(), APPLIED);
});

test('after control is refused neither answer can request control or send an answer', async t => {
  const f = await reading(t, cards.bash);
  const sessionTake = () => [...f.root.querySelectorAll('#conversation button')].find((item) => item.textContent === 'Prendre le contrôle')!;
  assert.deepEqual([f.said(), sessionTake().hidden], ['', true], 'nothing attempted, nothing said, no button to take control with');
  await f.tap(YES);
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-held' });
  await f.wait();
  const before = f.socket.sent.length;
  for (const label of [YES, 'Non']) await f.tap(label);
  assert.deepEqual(f.socket.sent.slice(before).filter(({ t }) => t === 'term.ctl'), []);
  assert.deepEqual(f.posts(), []);
  assert.deepEqual(f.buttons(), ['(' + YES + ')', '(Non)', OTHERS]);
  assert.equal(f.said(), '', 'control was refused before any send: no send is spoken of');
  const card = f.root.querySelector('.st-chatPermission')!;
  assert.ok(sessionTake().compareDocumentPosition(card) & f.window.Node.DOCUMENT_POSITION_FOLLOWING, 'take control comes before the request card');
  assert.equal(sessionTake().hidden, false);
  sessionTake().click();
  f.grant();
  await f.wait();
  await f.tap(YES);
  assert.equal(f.posts().length, 1, 'a fresh tap answers once control is there');
});
