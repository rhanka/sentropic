import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createSiteRouter } from '../server/router.ts';
import { principalOf } from '../server/v1/sharing.ts';
import { createShell } from '../shell/svelte/host.ts';
import { headerPreference, headerReplies, peekLimiter, readHeaderMessage } from '../shell/svelte/src/reader-header.ts';
import { artifactId, other, releaseId, site, viewer } from './fixtures/counting-store.ts';

const raw = `https://${artifactId}.pages.example.test`;
const hello = { ns: 'sentropic.host.v2', type: 'page.hello' };
const peek = { ns: 'sentropic.host.v2', type: 'page.peek-request', via: 'shortcut' };

test('header wire messages have literal shapes and come from the exact frame and origin', () => {
  const frame = {} as Window;
  const binding = { frame, targetOrigin: raw, reading: true };
  const message = { source: frame, isTrusted: true, origin: raw, ports: [], data: peek };
  assert.equal(readHeaderMessage(message, binding), 'shortcut');
  assert.equal(readHeaderMessage({ ...message, data: hello }, binding), 'hello');
  assert.equal(readHeaderMessage({ ...message, data: { ...hello, header: 'detached' } }, binding), 'detached');
  for (const bad of [
    { origin: site }, { source: {} as Window }, { isTrusted: false }, { ports: [new MessageChannel().port1] },
    { data: { ...hello, extra: 1 } }, { data: { ...peek, via: 'pin' } },
    { data: { ...hello, header: 'pinned' } }, { data: { ...hello, header: 'detached', extra: 1 } },
    { data: { ...peek, pinned: true } }, { data: Object.create(peek) },
    { data: { ...peek, get via() { throw new Error('getter must not run'); } } },
  ]) assert.equal(readHeaderMessage({ ...message, ...bad }, binding), undefined);
});

test('only two gestures count in a rolling second', () => {
  const allow = peekLimiter();
  assert.deepEqual([0, 100, 999, 1000, 1050, 1100].map(allow), [true, true, false, true, false, true]);
});

test('replies send current state, keep the final hello, and drop a stale frame or release', async (t) => {
  function frame() {
    const messages: unknown[][] = [];
    const element = { contentWindow: { postMessage: (...args: unknown[]) => messages.push(args) } } as unknown as HTMLIFrameElement;
    return { element, messages };
  }
  const first = frame();
  const second = frame();
  let pinned = true;
  let target = { frame: first.element, origin: raw, release: releaseId };
  const replies = headerReplies(() => target, () => pinned);
  t.after(replies.stop);
  replies.hello(target);
  replies.hello(target);
  replies.hello(target);
  pinned = false;
  replies.changed(false);
  const yes = [{ ns: 'sentropic.host.v2', type: 'host.state', pinned: true }, raw];
  const no = [{ ns: 'sentropic.host.v2', type: 'host.state', pinned: false }, raw];
  assert.deepEqual(first.messages, [yes, no]);
  await delay(120);
  assert.deepEqual(first.messages, [yes, no, no]);
  replies.hello(target);
  target = { ...target, frame: second.element, release: artifactId };
  await delay(120);
  assert.deepEqual(first.messages, [yes, no, no]);
  replies.hello(target);
  assert.deepEqual(second.messages, [no]);
});

test('storage separates people and artifacts, and tolerates unavailable localStorage', (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const set = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { configurable: true, value });
  const values = new Map();
  set({ getItem: values.get.bind(values), setItem: values.set.bind(values), removeItem: values.delete.bind(values) });
  const key = `first.${artifactId}`;
  assert.equal(headerPreference(key).pinned, undefined);
  headerPreference(key).save(false);
  headerPreference(key).markTipSeen();
  assert.deepEqual([...values], [[`pages.header.v1.${key}`, 'detached'], ['pages.header-tip.v1.first', '1']]);
  assert.equal(headerPreference(key).pinned, false);
  assert.equal(headerPreference(`second.${artifactId}`).pinned, undefined);
  assert.equal(headerPreference(`first.${releaseId}`).pinned, undefined);
  assert.equal(headerPreference(`first.${releaseId}`).tipSeen, true);
  const preference = headerPreference(key);
  preference.rememberDetached(releaseId);
  preference.save(true);
  assert.equal(headerPreference(key).detachedRelease, releaseId);
  assert.equal(headerPreference(key).pinned, true);
  assert.equal(headerPreference(`second.${artifactId}`).detachedRelease, undefined);
  preference.rememberDetached(undefined);
  assert.equal(headerPreference(key).detachedRelease, undefined);
  set({ getItem() { throw new Error('unavailable'); }, setItem() { throw new Error('unavailable'); } });
  const blocked = headerPreference(key);
  assert.equal(blocked.pinned, undefined);
  blocked.save(false);
  blocked.markTipSeen();
});

test('the site reader uses the account and stable artifact for live and pinned releases', async () => {
  const shell = createShell(site, new URL(site).host, 'v0');
  const options = { shell, auth: { session: async (request: Request) => request.headers.has('x-other') ? other : viewer },
    comments: { enabled: false }, ready: async () => {} };
  type SiteOptions = Parameters<typeof createSiteRouter>[0];
  const v1 = createSiteRouter({ ...options, v1: {
    readOnly: true, artifacts: { profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE) }, reader: { gate: async (id: string) => ({
      artifactId, releaseId, channel: id === releaseId ? 'pinned' : 'stable',
    }) },
  } } as unknown as SiteOptions);
  const legacy = createSiteRouter({ ...options, legacy: { readOnly: true, pages: { getPage: async (id: string) => ({
    id, releaseId, ownerIss: viewer.iss, ownerSub: viewer.sub,
  }) } } } as unknown as SiteOptions);
  const request = (router: typeof v1, id: string, second = false) => {
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    if (second) req.headers['x-other'] = '1';
    const path = `/p/${id}`;
    return router({ req, path, target: path, origin: site });
  };
  const key = (actor: typeof viewer) => {
    const person = createHash('sha256').update('pages-header/v1:' + principalOf(actor)).digest('hex').slice(0, 16);
    return `data-header-key="${person}.${artifactId}"`;
  };
  for (const [router, id, second] of [[v1, artifactId, false], [v1, releaseId, false],
    [v1, artifactId, true], [legacy, artifactId, false]] as const) {
    const response = await request(router, id, second);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes(key(second ? other : viewer)), body);
    assert.ok(!body.includes(key(second ? viewer : other)));
  }
  assert.doesNotMatch(await (await shell.render('/'))!.text(), /data-header-key/);
});
