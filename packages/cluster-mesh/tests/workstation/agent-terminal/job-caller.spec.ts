// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/perl'))('identifies the pane after reading a piped brief', async () => {
  // Only the caller check runs in this stand-in pilot. Load the source siblings on Node 24.
  const probe = `
    import { registerHooks } from 'node:module';
    import { readFileSync } from 'node:fs';
    registerHooks({ resolve(name, context, next) {
      return next(name.startsWith('.') ? name.replace(/\\.js$/, '.ts') : name, context);
    } });
    const { stdinPeer } = await import('./src/workstation/lane-pilot/cli.ts');
    const { verifyCallerCgroup } = await import('./src/workstation/lane-pilot/caller-cgroup.ts');
    if (readFileSync(0, 'utf8') !== 'private brief') process.exit(1);
    console.log(JSON.stringify(verifyCallerCgroup({ ipcSocket: 0, peerCredReader: stdinPeer, expectedUid: process.getuid() })));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', probe], { stdio: 'pipe', timeout: 4000 });
  let output = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', part => { output += part; });
  child.stdin.end('private brief');
  expect((await once(child, 'close'))[0], output).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ ok: true, callerPid: process.pid, source: 'so-peercred' });
});
