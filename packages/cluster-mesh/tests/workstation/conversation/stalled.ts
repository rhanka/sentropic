import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { expect } from 'vitest';
import { resolveShareAllowlistFilePath } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';

export async function stalled(
  where: { configDir: string; root: string; env: Record<string, string> },
  run: (pins: () => string[]) => void | Promise<void>,
  crash = false,
) {
  const file = resolveShareAllowlistFilePath(where);
  const child = fork(new URL('./pending-sender.mjs', import.meta.url), [file, where.root, '', 'stalled'],
    { execArgv: [], env: where.env });
  const pins = () => readdirSync('/dev/shm').filter(name =>
    name.startsWith('.sentropic-sx-') && name.includes('.' + child.pid + '.'));
  const exit = once(child, 'exit');
  // The child can exit before its final IPC message is delivered.
  const closed = once(child, 'close');
  const responses: unknown[] = [];
  child.on('message', value => responses.push(value));
  try {
    expect((await Promise.race([once(child, 'message'), exit]))[0]).toBe('checked');
    await run(pins);
  } finally {
    if (child.connected) child.send(crash ? 'crash' : 'release');
    await closed;
  }
  expect((await exit)[0]).toBe(0);
  if (!crash) expect(responses).toEqual(['checked', 'withheld']);
}
