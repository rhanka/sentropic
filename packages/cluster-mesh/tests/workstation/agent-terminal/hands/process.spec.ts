// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runProcess } from '../../../../src/workstation/agent-terminal/hands/process.js';

it.each(['ended', 'timeout'])('stops an observed detached grandchild on %s and reports unknown leftovers', async how => {
  const worker = `setInterval(() => {}, 1000)`;
  const parent = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { detached: true, stdio: 'ignore' });
    console.log(child.pid);
    child.unref();
    setTimeout(() => {}, ${how === 'ended' ? 300 : 3000});
  `;
  const end = await runProcess({
    file: process.execPath, args: ['-e', parent], cwd: '/tmp', env: {}, host: true,
    timeoutMs: how === 'ended' ? 3000 : 700, signal: new AbortController().signal,
  });
  const pid = Number(end.output.trim());
  const state = () => {
    try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)?.[0]; }
    catch { return undefined; }
  };
  try {
    expect(pid).toBeGreaterThan(1);
    expect(end).toMatchObject({ how, left: 'unknown' });
    expect([undefined, 'Z', 'X']).toContain(state());
  } finally {
    if (pid > 1 && state() && state() !== 'Z') try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
