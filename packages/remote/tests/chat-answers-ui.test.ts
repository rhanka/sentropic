import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { localizeTexts } from '../src/ui/i18n/text.ts';
import { address, button } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';

// The messages that the workstation, the site and this page agree on. No lane changes them alone.
const file = readFileSync(new URL('./fixtures/ANSWER-EXAMPLES.json', import.meta.url));
assert.equal(createHash('sha256').update(file).digest('hex'), 'f6f1277b31662d693d532c8fadcbf925c7c71a0910d6860c9a48df62c3a44358');
const examples = JSON.parse(String(file));
const { cards, limits } = examples;

const YES = 'Oui, cette fois';
const OTHERS = 'Autres choix dans le terminal';
const THERE = 'Répondre dans le terminal';
const SENT = 'Envoyé…';
const APPLIED = 'Réponse remise à Codex.';

const told = ({ event, data }: any): ChatEvent => ({ type: event, ...data });
/** The turn of a card. The two cards of 8 KiB have a record only: the site gives the first one a handle. */
function turnOf({ page, record }: any): ChatEvent[] {
  const { turnId, data } = record.payload;
  const asked = page ? told(page) : { type: 'status', streamId: turnId, sequence: 2, data: { state: data.status, ...data.metadata, approvalId: data.metadata.requestId } } as ChatEvent;
  return [{ type: 'status', streamId: asked.streamId, sequence: 1, data: { state: 'started' } } as ChatEvent, asked];
}

/** The page in French, an hour before the requests end, on a screen where all that is drawn is in sight. */
async function reading(t: TestContext, ...story: any[]) {
  let now = 10_000;
  t.mock.method(Date, 'now', () => cards.bash.page.data.data.expiresAt - 3_600_000);
  t.mock.method(performance, 'now', () => now);
  const f = await conversation(t, { says: examples.capabilities.on.page.data.data, story: story.flatMap(turnOf), before({ root, window }) {
    root.ownerDocument.documentElement.lang = 'fr';
    localizeTexts(root);
    window.IntersectionObserver = class {
      observe: (target: unknown) => void;
      constructor(run: any) { this.observe = (target) => run([{ target, isIntersecting: true, intersectionRatio: 1, time: now }]); }
      disconnect() {}
    } as any;
  } });
  const text = (selector: string) => [...f.root.querySelectorAll(selector)].map((node) => node.textContent);
  const fire = (name: string, type: string, detail = 0) =>
    void button(f.root, name).dispatchEvent(new f.window.MouseEvent(type, { bubbles: true, detail }) as unknown as Event);
  return {
    ...f, text, fire,
    /** The buttons of the card. One in brackets does not answer. */
    buttons: () => [...f.root.querySelectorAll('.st-chatPermission button')].map((node) => node.getAttribute('aria-disabled') ? `(${node.textContent})` : node.textContent),
    said: () => text('.st-chatPermission__status').join(' + '),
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
    /** The page lost its place: the site tells the conversation again, and its last word on each answer. */
    async back(...receipts: object[]) {
      f.site.next.bootstrap = { events: story.flatMap(turnOf).map(({ type, ...row }) => ({ ...row, eventType: type })), receipts };
      await f.site.signal('stream_ready', { data: { resync: true } });
      await f.wait(250);
      await f.wait();
    },
  };
}

test('each card of the examples shows every field and its buttons', async (t) => {
  const permission = [YES, 'Non', OTHERS];
  const { content } = JSON.parse(cards.largest.record.payload.data.metadata.target);
  const shown: Record<string, [string[], string[]]> = {
    bash: [['command: make test SCOPE=tests/a.test.ts', 'description: Lance les tests d’un fichier', 'timeout: 120000'], permission],
    bashThatWidens: [['dangerouslyDisableSandbox: true', 'run_in_background: true',
      'command: printf \'a\\u00a0b\' > out.txt\\r\necho "\\u00a0 📦" \\u202e# fin', 'description: Écrit un fichier'], permission],
    edit: [['replace_all: true', 'Fichier: /work/project/src/a.ts', '- const a = 1;\n+ const a = 2;\n+ const b = 3;\n'], permission],
    write: [['Fichier: /work/project/src/b.ts', 'content: export const b = 1;\n'], permission],
    webFetch: [['url: https://example.com/doc?page=2', 'prompt: Donne la version actuelle'], permission],
    question: [['Base: Quelle base pour les tests ?'], ['PostgreSQL', 'SQLite', 'Aucune', 'Ne pas répondre', OTHERS]],
    largest: [['Fichier: /work/project/big.txt', 'content: ' + content], permission],
  };
  const { root, tell, buttons, text } = await reading(t);
  const lineOf = (line: Element) => ({ DEL: '- ', INS: '+ ' }[line.tagName] ?? '') + line.textContent;
  for (const [name, card] of Object.entries<any>(cards)) {
    await tell(...turnOf(card));
    const args = [...root.querySelectorAll('.st-chatPermission .st-chatArgument')].map((arg) => [...arg.children].map((part) =>
      part.children.length ? [...part.children].map(lineOf).join('\n') : part.textContent).join(': '));
    assert.deepEqual([args, buttons()], shown[name] ?? [[], [THERE]], name);
    assert.equal(text('.st-chatPermission__actions, .st-chatPermission__status').length, shown[name] ? 2 : 0, name);
    if (name === 'question') assert.deepEqual(text('.st-chatPermission__request > p'), ['La même qu’en production', 'Plus rapide, moins fidèle', 'Des objets en mémoire']);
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
    assert.deepEqual([f.said(), f.buttons().filter((other) => !other!.startsWith('('))], [SENT, [OTHERS]], 'the choice is locked, the terminal is not');
    await f.tap(label);
    const [{ body, headers }, ...more] = f.posts();
    assert.deepEqual([body, more], [request.body, []]);
    for (const header of ['Content-Type', 'X-Remote-Epoch', 'X-Remote-Revision']) assert.equal(headers.get(header), request.headers[header]);
    assert.equal(headers.get('X-Remote-View'), 'v'.repeat(32));
    assert.match(headers.get('Idempotency-Key')!, /^7:[\w-]{36}$/);
    await f.tell(told(receipt.page));
    assert.equal(f.said(), APPLIED);
    await f.tell(told(resolved.page));
    assert.deepEqual([f.text('.st-chatPermission'), f.buttons()], [[APPLIED], []]);
    assert.doesNotMatch(f.root.innerHTML, new RegExp([body.approvalId, body.argsDigest, 'ask:'].join('|')), 'what names the request stays out of the page');
  });
});
