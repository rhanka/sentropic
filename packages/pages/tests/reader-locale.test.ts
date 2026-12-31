import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readerLocale } from '../shell/svelte/src/reader-locale.ts';

const origin = 'https://page.example.test';
const message = (locale: string) => ({ type: 'pages.locale.v1', locale });

test('the reader accepts only the loaded frame and never echoes received locale', async t => {
  const posts: unknown[][] = [];
  const source = { postMessage: (...args: unknown[]) => posts.push(args) };
  let target = { frame: { contentWindow: source } as unknown as HTMLIFrameElement, origin, release: 'first' };
  let current: 'fr' | 'en' = 'fr';
  const channel = readerLocale(() => target, () => current, next => { current = next; });
  t.after(channel.stop);
  const event = { source: source as unknown as Window, origin, isTrusted: true, ports: [], data: message('en') };
  channel.receive(event);
  assert.equal(current, 'fr');
  channel.loaded();
  assert.deepEqual(posts, [[message('fr'), origin]]);
  for (const bad of [
    { source: {} as Window }, { origin: origin + '.example' }, { isTrusted: false },
    { ports: [new MessageChannel().port1] }, { data: { ...message('en'), extra: 1 } },
    { data: message('FR') }, { data: { locale: 'en' } }, { data: ['pages.locale.v1', 'en'] },
  ]) channel.receive({ ...event, ...bad });
  assert.equal(current, 'fr');

  channel.changed();
  channel.receive(event);
  for (let count = 0; count < 30; count++) channel.receive({ ...event, data: message('fr') });
  assert.equal(current, 'en');
  await delay(330);
  assert.deepEqual(posts, [[message('fr'), origin]]);

  target = { ...target, release: 'second' };
  channel.receive({ ...event, data: message('fr') });
  assert.equal(current, 'en');
  channel.loaded();
  assert.deepEqual(posts, [[message('fr'), origin], [message('en'), origin]]);
});
