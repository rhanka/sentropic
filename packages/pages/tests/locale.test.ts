import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from 'svelte/store';

test('Pages opens in the language of the browser until a language is chosen', async (t) => {
  const names = ['localStorage', 'navigator'] as const;
  const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  t.after(() => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  let run = 0;
  const open = async (saved: string | null, ...languages: string[]) => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => saved } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages } });
    const { locale } = await import(new URL(`../shell/svelte/src/locale.ts?run=${++run}`, import.meta.url).href);
    return get(locale);
  };
  assert.equal(await open(null, 'en-US', 'fr'), 'en');
  assert.equal(await open(null, 'de', 'fr-CA', 'en'), 'fr');
  assert.equal(await open(null, 'de'), 'fr', 'neither language: French');
  assert.equal(await open('browser', 'en'), 'en');
  assert.equal(await open('fr', 'en'), 'fr');
  assert.equal(await open('en', 'fr'), 'en');
});
