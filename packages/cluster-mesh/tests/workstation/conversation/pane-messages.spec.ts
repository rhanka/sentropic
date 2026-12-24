import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inboxDir, inboxDirRaw, localStorePaths } from '../../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { messages } from '../../../src/workstation/conversation/pane-messages.js';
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
  const file = setup(root)();
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => !!last());
  expect(last()?.messages).toBeUndefined();
  presences.push({ instance: owner, sessionId: 'main', state: 'running', heartbeatAt: new Date().toISOString(),
    launchContext: { nativePty: { session: 'demo' } } });
  await until(() => last()?.messages === 1);
  expect(JSON.stringify(last())).not.toContain('PRIVATE');
  writeFileSync(file, 'bad');
  await until(() => last()?.messages === undefined);
});
