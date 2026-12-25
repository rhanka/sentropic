import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { inboxDir, inboxDirRaw, localStorePaths } from '../../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { MessageCounter, messages } from '../../../src/workstation/conversation/pane-messages.js';
import { shared, until } from './broker.js';
import { temporaryFolder } from './fixtures.js';

const owner = 'claude:Demo';
function setup(root: string) {
  const paths = localStorePaths(root);
  for (const dir of [paths.registry, paths.inbox]) mkdirSync(dir, { recursive: true });
  writeFileSync(paths.subagentAudit, '');
  const child = owner + '~Worker';
  writeFileSync(paths.subagents, JSON.stringify({ parentInstance: owner, name: 'Worker', id: child,
    createdAt: new Date().toISOString() }));
  return (recipient = owner, raw = false) => {
    const path = (raw ? inboxDirRaw : inboxDir)(paths, recipient);
    mkdirSync(path, { recursive: true });
    const file = join(path, 'a.json');
    writeFileSync(file, JSON.stringify({ protocol: 'sentropic.h2a', version: '0.1', id: 'same', type: 'event',
      actor: { instance: 'PRIVATE' }, body: { text: 'PRIVATE' }, createdAt: new Date().toISOString() }));
    return file;
  };
}

it('counts each recipient and envelope once and omits incomplete counts', async () => {
  const root = temporaryFolder();
  expect(await messages(root, owner)).toBeUndefined();
  const put = setup(root);
  expect(await messages(root, owner)).toBe(0);
  put();
  put(owner, true);
  put('claude:other');
  const child = put(owner + '~Worker');
  expect(await messages(root, owner)).toBe(2);
  writeFileSync(child, '{}');
  expect(await messages(root, owner)).toBeUndefined();
});

it('publishes only the number for a fresh owner and removes it on loss of evidence', async () => {
  const { root, presences, broker } = await shared(true);
  setup(root)();
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => !!last());
  expect(last()?.messages).toBeUndefined();
  presences.push({ instance: owner, sessionId: 'main', state: 'running', heartbeatAt: new Date().toISOString(),
    launchContext: { nativePty: { session: 'demo' } } });
  await until(() => last()?.messages === 1);
  expect(JSON.stringify(last())).not.toContain('PRIVATE');
  presences.length = 0;
  await until(() => last()?.messages === undefined);
});

it('skips unchanged directories, retries failures and clears lost or changed owners', async () => {
  const root = temporaryFolder();
  const put = setup(root);
  let now = 0;
  const counter = new MessageCounter(() => now);
  const scan = vi.fn(messages);
  const poll = () => counter.sample(root, owner, scan);
  expect(await poll()).toBe(0);
  now += 30000;
  expect(await poll()).toBe(0);
  expect(scan).toHaveBeenCalledTimes(1);
  const file = put(owner + '~Worker');
  now += 30000;
  expect(await poll()).toBe(1);
  expect(await counter.sample(root, undefined, scan)).toBeUndefined();
  expect(await poll()).toBeUndefined();
  now += 30000;
  expect(await poll()).toBe(1);
  expect(await counter.sample(root, 'other', scan)).toBeUndefined();
  writeFileSync(file, '{}');
  now += 30000;
  expect(await poll()).toBeUndefined();
  put(owner + '~Worker');
  expect(await poll()).toBeUndefined();
  now += 30000;
  expect(await poll()).toBe(1);
  expect(scan).toHaveBeenCalledTimes(5);
});

it('detects an in-place registry update and retries a failed scan without another edit', async () => {
  const root = temporaryFolder();
  const put = setup(root);
  put(owner + '~Worker');
  let now = 0;
  const counter = new MessageCounter(() => now);
  const scan = vi.fn(messages);
  const poll = () => counter.sample(root, owner, scan);
  expect(await poll()).toBe(1);
  writeFileSync(localStorePaths(root).subagents, '');
  scan.mockResolvedValueOnce(undefined);
  now += 30000;
  expect(await poll()).toBeUndefined();
  now += 30000;
  expect(await poll()).toBe(0);
  expect(scan).toHaveBeenCalledTimes(3);
});
