// A different process can finish a handoff while the synchronous verb waits.
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withHandoff } from '../../../src/workstation/conversation/handoff.ts';

const [file, root, receipt, mode] = process.argv.slice(2);
await withHandoff(dirname(file), root, async current => {
  const shared = async () => JSON.parse(await readFile(file, 'utf8')).entries.length === 1;
  if (!await shared()) throw new Error('missing synthetic share');
  const release = once(process, 'message');
  process.send('checked');
  if (mode === 'stalled') {
    await release;
    return;
  }
  // The decision preceded the mutation. Simulate descheduling until the new
  // store is already visible. The receipt stands for a completed socket call.
  while (await shared()) await delay(2);
  if (current()) await writeFile(receipt, 'handed off');
});
process.disconnect();
