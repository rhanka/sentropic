import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { emitRemoteAgent } from './fixtures/emit-remote-agent.js';
import { day, pairingSite } from './fixtures/pairing-site.js';

it('serializes two real processes across both requests and reuses the committed lease', async () => {
  const link = await pairingSite();
  link.client.stop();
  link.advance(2 * day, false);
  const dist = join(link.box.base, 'dist');
  emitRemoteAgent(dist);
  const args = [dist, link.box.configDir, createRequire(import.meta.url)('../../package.json').version,
    JSON.stringify(link.binding)];
  const children = [0, 1].map(() => fork(new URL('./fixtures/renewal-worker.mjs', import.meta.url), args, {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: link.box.env,
  }));
  const exits = children.map(child => once(child, 'exit'));
  const results: string[] = [];
  const events: string[] = [];
  try {
    const ready = children.map(async (child, i) => {
      const msg = await Promise.race([once(child, 'message'), exits[i]]);
      expect(msg[0]).toBe('ready');
      child.on('message', async (request: string | { url: string; body: string }) => {
        if (typeof request === 'string') return results.push(request);
        events.push(i + new URL(request.url).pathname);
        const response = await link.fetchImpl(request.url, {
          method: 'POST', body: request.body, headers: { 'content-type': 'application/json' },
        });
        // Keep the critical section occupied while the contender runs.
        await new Promise(resolve => setTimeout(resolve, 60));
        if (child.connected) child.send({ status: response.status, body: await response.text() });
      });
    });
    await Promise.all(ready);
    for (const child of children) child.send('go');
    expect(await Promise.all(exits)).toEqual([[0, null], [0, null]]);
    expect(results).toEqual(['renewed', 'renewed']);
    expect(link.posts()).toHaveLength(2); // initial admission plus one shared refresh
    expect(events[0]).toContain('/refresh/challenge');
    expect(events[1]).toBe(events[0].replace('/challenge', ''));
  } finally {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.allSettled(exits);
  }
}, 30_000);
