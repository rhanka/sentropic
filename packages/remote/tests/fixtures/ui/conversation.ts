import { openConversation } from './browser.ts';
import type { TestContext } from 'node:test';
import { mountRemote } from '../../../src/ui/catalogue/index.ts';
import { QUIET_MS } from '../../../src/ui/chat/feed.ts';
import type { SessionRow } from '../../../src/ui/catalogue/naming.ts';
import type { ChatEvent, Fields } from '../../../src/ui/chat/reader.ts';
import { RETURN_PAUSE_MS } from '../../../src/ui/terminal/submission.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './browser.ts';
import { capabilities, conversationSite, flow } from './site.ts';

/** What a workstation says of a session today: it is read here, and written in its terminal. */
export const readOnly = { ...capabilities, readyForInput: false, literalInput: 'unavailable' };

/**
 * The conversation of an open session, without control. `before`: what the person does there while no conversation is known yet.
 * `old`: a browser whose sheets cannot give a field the height of its text.
 */
export async function conversation(t: TestContext, { says = readOnly, story = [], phone = false, old = false, locale, row = {}, before }:
  { row?: Partial<SessionRow>; says?: Fields; story?: readonly ChatEvent[]; phone?: boolean; old?: boolean; locale?: 'fr' | 'en'; before?: (page: ReturnType<typeof browserFixture>) => void } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  if (locale) f.root.ownerDocument.documentElement.lang = locale;
  const watched = new Map<Element, () => void>();
  if (old) {
    Object.defineProperty(f.window, 'CSS', { value: { supports: () => false } });
    Object.defineProperty(f.window, 'ResizeObserver', { value: function (heard: () => void) {
      return { observe: (node: Element) => watched.set(node, heard), disconnect() {} };
    } });
  }
  if (phone) f.window.matchMedia = ((query: string) => ({ matches: query.includes('coarse'), addEventListener() {}, removeEventListener() {} })) as never;
  const site = conversationSite();
  const app = mountRemote(f.root, { ...f, fetchImpl: site.fetch, autoReconnect: true, schedule: () => () => {} });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  const wait = async (ms = 0) => { t.mock.timers.tick(ms); await flow(); await new Promise<void>((resolve) => { f.window.requestAnimationFrame(() => resolve()); }); };
  socket.ready();
  // Codex needs the word of its workstation to be answered from here.
  row = { canAnswer: true, ...row };
  socket.emit(snapshotPart(1, 'desk', 'a', [{ ...work, ...row }]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit({ ...opened, chatViewRef: 'v'.repeat(32) });
  before?.(f);
  await flow();
  await site.say(says);
  await site.tell(story);
  await wait(QUIET_MS);
  const composer = f.root.querySelector('st-chat-composer, #conversation .compose')!;
  const field = composer.querySelector('textarea')!;
  return {
    ...f, site, socket, field, wait,
    main: () => composer.querySelector<HTMLButtonElement>('.chat-composer-stop-button') ??
      composer.querySelector<HTMLButtonElement>('[data-testid="chat-composer-send-button"], st-chat-composer > button')!,
    fieldReason: () => {
      const id = field.getAttribute('aria-describedby');
      return id ? field.ownerDocument.getElementById(id)!.textContent! : '';
    },
    notice: () => f.root.querySelector('#conversation .note[role="status"]')!.textContent!.trim(),
    delivery: (text: string) => {
      const turn = [...f.root.querySelectorAll('article[data-role="user"]')].findLast(node =>
        node.querySelector('.st-chatMessage__text')?.textContent === text && node.querySelector('.delivery'));
      return Array.from(turn?.querySelectorAll('.delivery > span') ?? [], node => node.textContent).join(' ');
    },
    write(text: string) { field.value = text; field.dispatchEvent(new f.window.Event('input', { bubbles: true }) as unknown as Event); },
    enter() {
      const event = new f.window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true });
      field.dispatchEvent(event as unknown as Event);
      return event.defaultPrevented;
    },
    grant: (epoch = 7) => socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch }),
    /** The field comes back in sight, or has another width. */
    resized: () => watched.get(field)?.(),
    /** The list says something else of this session. */
    list: (catSeq: number, state: string) => socket.emit({ t: 'cat.delta', ch: 1, catSeq, nodeId: 'desk', removes: [],
      upserts: [{ ...work, ...row, summary: { state } } as unknown as typeof work] }),
    /** The same, in the words of a workstation that measures it. */
    async activity(catSeq: number, activity: string) {
      socket.emit({ t: 'cat.delta', ch: 1, catSeq, nodeId: 'desk', removes: [], upserts: [{ ...work, ...row, summary: { activity } } as unknown as typeof work] });
      await wait();
    },
    typed: () => socket.sent.filter((record) => record.t === 'term.in').map(({ dataB64 }) => Buffer.from(dataB64, 'base64').toString()),
    async applied(inSeq: number) { socket.emit({ t: 'term.in.ack', ch: 2, inSeq, result: 'applied' }); await wait(RETURN_PAUSE_MS); },
  };
}
