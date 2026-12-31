import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_HASH_BYTES, MAX_LINK_LENGTH, NAVIGATE_TYPE, OPEN_LINK_TYPE, destinationAction, destinationHref, destinationPath, readLinkRequest, readNavigationRequest } from '../shell/svelte/src/reader-navigation.ts';

const FRAME = { contentWindow: 'frame' };
const ORIGIN = 'https://r-7.o.example';
const ARTIFACT = '3f0a1b2c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const message = (hash: unknown) => ({ type: NAVIGATE_TYPE, artifactId: ARTIFACT, hash });

test('links between pages use the available destination and draft status', () => {
  assert.equal(destinationAction({ sameOwner: true }, false), 'open');
  assert.equal(destinationAction({ sameOwner: true }, true), 'confirm');
  assert.equal(destinationAction({ sameOwner: false, title: 'Garden guide', author: 'Morgan Green' }, false), 'confirm');
  assert.equal(destinationAction({ sameOwner: false }, false), 'confirm');
  assert.equal(destinationAction(null, false), 'closed');
  assert.equal(destinationAction(null, true), 'closed');
  assert.equal(destinationAction(undefined, false), 'confirm');
  assert.equal(destinationAction(undefined, true), 'confirm');
  assert.equal(destinationHref({ artifactId: ARTIFACT, hash: '#part ' }, ORIGIN), `${ORIGIN}/p/${ARTIFACT}#part%20`);
});
type Over = { source?: unknown; origin?: string; frame?: unknown; targetOrigin?: string | null; reading?: boolean };

function read(data: unknown, over: Over = {}) {
  return readNavigationRequest(
    { source: 'source' in over ? over.source : FRAME, origin: over.origin ?? ORIGIN, data },
    { frame: 'frame' in over ? over.frame : FRAME, targetOrigin: 'targetOrigin' in over ? over.targetOrigin : ORIGIN, reading: over.reading ?? true },
  );
}

test('valid-navigation-request', () => {
  const empty = message('');
  const request = read(empty);
  assert.deepEqual(request, { artifactId: ARTIFACT, hash: '' });
  assert.notEqual(request, empty);
  assert.deepEqual(Object.keys(request!), ['artifactId', 'hash']);
  assert.equal(destinationPath({ artifactId: ARTIFACT, hash: '' }), `/p/${ARTIFACT}`);
  const boundary = `#${'é'.repeat(1023)}a`;
  assert.equal(new TextEncoder().encode(boundary).length, MAX_HASH_BYTES);
  for (const hash of ['#section', '#', boundary, `#${'a'.repeat(2047)}`, '#\uD83D\uDE00']) {
    assert.deepEqual(read(message(hash)), { artifactId: ARTIFACT, hash }, hash);
    assert.equal(destinationPath({ artifactId: ARTIFACT, hash }), `/p/${ARTIFACT}${hash}`);
  }
  assert.deepEqual(read(Object.assign(Object.create(null), message('#x'))), { artifactId: ARTIFACT, hash: '#x' });
  assert.deepEqual(read({ ...message('#x'), disposition: 'new-tab' }), { artifactId: ARTIFACT, hash: '#x', disposition: 'new-tab' });
  assert.deepEqual(read({ ...message(''), disposition: 'unavailable' }), { artifactId: ARTIFACT, hash: '', disposition: 'unavailable' });
  assert.equal(read({ ...message('#x'), disposition: 'unavailable' }), null);
  assert.equal(read({ ...message('#x'), disposition: '_top' }), null);
});

test('wrong-source-origin-rejected', () => {
  const unbound: Over[] = [{ source: {} }, { source: null }, { frame: null }, { frame: undefined }, { frame: { ...FRAME } }, { reading: false }, { targetOrigin: '' }, { targetOrigin: null }];
  for (const over of unbound) assert.equal(read(message('#x'), over), null);
  const foreign = ['http://r-7.o.example', 'https://r-7.o.example:8443', 'https://r-7.o.example/', 'https://R-7.O.EXAMPLE', 'https://r-7.o.example.evil', 'https://r-7.o.exampl', ''];
  for (const origin of foreign) assert.equal(read(message('#x'), { origin }), null, origin);
});

test('link-request-names-another-site-and-comes-from-the-page', () => {
  const link = (data: unknown, over: { source?: unknown; origin?: string; frame?: unknown; reading?: boolean } = {}) => readLinkRequest(
    { source: over.source ?? FRAME, origin: over.origin ?? ORIGIN, data },
    { frame: 'frame' in over ? over.frame : FRAME, targetOrigin: ORIGIN, reading: over.reading ?? true }, 'o.example');
  const ask = (url: unknown) => ({ type: OPEN_LINK_TYPE, url });
  for (const url of ['https://outside.example/', 'http://outside.example/a?b=1#c', 'https://notes-o.example/', 'https://o.example.evil/']) assert.equal(link(ask(url)), url);
  const outside = ask('https://outside.example/');
  for (const over of [{ source: {} }, { origin: 'https://other.o.example' }, { frame: null }, { reading: false }]) assert.equal(link(outside, over), null, JSON.stringify(over));
  for (const data of [{ ...outside, features: 'popup' }, { type: OPEN_LINK_TYPE }, { ...outside, type: NAVIGATE_TYPE }, [outside], null]) assert.equal(link(data), null);
  for (const url of ['https://o.example/', 'https://o.example./', 'https://r-7.o.example/', 'https://O.example/', 'https://user@outside.example/', 'https://:pass@outside.example/',
    'javascript:alert(1)', 'data:text/html,x', 'blob:https://outside.example/x', 'about:blank', 'file:///etc/passwd', 'mailto:a@outside.example',
    'outside.example', '//outside.example/', ' https://outside.example/', 'https://outside.example/\n', `https://outside.example/${'a'.repeat(MAX_LINK_LENGTH)}`, 7, null]) {
    assert.equal(link(ask(url)), null, String(url).slice(0, 60));
  }
});

test('inherited-value-never-supplies-a-field', () => {
  // A field is read from an own data property. `'value' in descriptor` would
  // accept an inherited one, so an enumerable `value` on Object.prototype must
  // not turn a getter-only field into data.
  const prototype = Object.prototype as unknown as Record<string, unknown>;
  const previous = Object.getOwnPropertyDescriptor(prototype, 'value');
  prototype.value = '#x';
  try {
    assert.equal(read({ type: NAVIGATE_TYPE, artifactId: ARTIFACT, get hash() { return '#x'; } }), null, 'own getter supplied the hash');
    // The guard stays narrow: an own data field still reads while the prototype
    // carries `value`.
    assert.deepEqual(read(message('#x')), { artifactId: ARTIFACT, hash: '#x' });
  } finally {
    delete prototype.value;
    if (previous) Object.defineProperty(prototype, 'value', previous);
  }
  assert.deepEqual(read(message('#x')), { artifactId: ARTIFACT, hash: '#x' });
});

test('extra-fields-and-invalid-target-rejected', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const hostile: Record<string, unknown> = {
    'extra key': { ...message('#x'), extra: 'x' },
    'symbol key': { ...message('#x'), [Symbol('extra')]: 'x' },
    'non-enumerable extra': Object.defineProperty({ ...message('#x') }, 'extra', { value: 'x' }),
    'accessor field': Object.defineProperty({ type: NAVIGATE_TYPE, artifactId: ARTIFACT }, 'hash', { get: () => '#x', enumerable: true }),
    'throwing getter': { type: NAVIGATE_TYPE, hash: '#x', get artifactId(): string { throw new Error('artifactId'); } },
    'inherited field': Object.assign(Object.create({ hash: '#x' }), { type: NAVIGATE_TYPE, artifactId: ARTIFACT }),
    'missing own field': Object.assign(Object.create(null), { type: NAVIGATE_TYPE, artifactId: ARTIFACT }),
    'wrong type': { ...message('#x'), type: 'pages.navigate.v2' },
    'undefined type': { ...message('#x'), type: undefined },
    array: [message('#x')],
    null: null,
    instance: new (class { type = NAVIGATE_TYPE; artifactId = ARTIFACT; hash = '#x'; })(),
    revoked: revoked.proxy,
    'ownKeys trap': new Proxy(message('#x'), { ownKeys: () => { throw new Error('ownKeys'); } }),
    'getPrototypeOf trap': new Proxy(message('#x'), { getPrototypeOf: () => { throw new Error('proto'); } }),
    'descriptor trap': new Proxy(message('#x'), { getOwnPropertyDescriptor: () => { throw new Error('descriptor'); } }),
  };
  for (const [label, data] of Object.entries(hostile)) assert.equal(read(data), null, label);
  for (const artifactId of [ARTIFACT.toUpperCase(), `{${ARTIFACT}}`, ARTIFACT.slice(0, 8), `${ARTIFACT}0`, 42]) {
    assert.equal(read({ ...message('#x'), artifactId }), null);
  }
  const long = `#${'é'.repeat(1024)}`;
  assert.equal(new TextEncoder().encode(long).length, MAX_HASH_BYTES + 1);
  for (const hash of ['x', '/#x', ' #x', 42, long, `#${'a'.repeat(2048)}`, '#a\u0000b', '#a\u001f', '#a\u007f', '#a\u009f', '#a\nb', '#\uD800', '#a\uDC00b']) {
    assert.equal(read(message(hash)), null, String(hash));
  }
});
