// A different process can finish a handoff while the synchronous verb waits.
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withHandoff } from '../../../src/workstation/conversation/handoff.ts';

const [file, root, receipt, mode] = process.argv.slice(2);
await withHandoff(dirname(file), root, async current => {
  const shared = async () => JSON.parse(await readFile(file, 'utf8')).entries.length === 1;
  if (!await shared() || !current()) throw new Error('missing synthetic share');
  const release = once(process, 'message');
  process.send('checked');
  if (mode === 'terminal') {
    // The same event loop must finish a terminal lock acquisition before
    // it can release this conversation pin. Wait only on our test store.
    const lock = join(dirname(file), '.exclusions.lock');
    const end = performance.now() + 2000;
    while (current() || existsSync(lock)) {
      if (performance.now() > end) throw new Error('terminal never released');
      await delay(2);
    }
    await writeFile(receipt, current() ? 'handed off' : 'withheld');
    return;
  }
  if (mode === 'stalled') {
    if ((await release)[0] === 'crash') process.exit(0);
    // Dispatch on a real IPC socket with the authorization read before the stall.
    if (current()) process.send('handed off');
    else process.send('withheld');
    return;
  }
  // The writer must wait for the registration even during a short pause.
  while (await shared()) await delay(2);
  await writeFile(receipt, current() ? 'handed off' : 'withheld');
});
process.disconnect();
