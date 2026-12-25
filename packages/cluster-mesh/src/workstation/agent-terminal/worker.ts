import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { ClosedSpace } from './hands/closed-space.js';
import { createGitHand } from './hands/git.js';
import { createListHand, createReadHand, createSearchHand } from './hands/reading.js';
import { cleanOutput, maskText } from './hands/text.js';

// Only used inside the lane's read-only namespace. The private gitdir was prepared
// by the pilot at the verified base. Never discover a gitdir from a checkout file.
function fixedGit(covered: string[]): ClosedSpace {
  return {
    missing: async () => null, changed: async () => null,
    async run({ argv: [file, ...args], readOnly, network, gitWrite, timeoutMs }) {
      if (file !== '/usr/bin/git' || !readOnly || network || gitWrite) throw new Error('Read-only Git required');
      const result = spawnSync(file, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 << 20,
        stdio: ['ignore', 'pipe', 'ignore'], env: { GIT_DIR: '/git', GIT_WORK_TREE: '/work',
          GIT_ALTERNATE_OBJECT_DIRECTORIES: '/objects', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
          GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' } });
      if (result.error || result.status !== 0) throw new Error('Git read failed');
      return { entered: true, how: 'ended', code: 0, dropped: 0, left: 0, followed: true, notes: [], covered,
        raw: () => result.stdout, output: maskText(cleanOutput(result.stdout.toString())) };
    },
  };
}

/** One private pipe, one brief. The host handles inference and sends only tool arguments back. */
export async function serveBrief(input: Readable, output: Writable, root: string) {
  const folder = { root, single: true }, covered: string[] = [];
  const hands = [createListHand(folder), createReadHand(folder, new Map()), createSearchHand(folder), createGitHand(folder, fixedGit(covered))];
  const send = (data: unknown) => output.write(JSON.stringify(data) + '\n');
  const lines = createInterface({ input, crlfDelay: Infinity });
  let first = true;
  for await (const line of lines) {
    const data = JSON.parse(line);
    if (first) {
      first = false;
      covered.push(...data.covered);
      send({ prompt: data.prompt, hands });
      continue;
    }
    const hand = hands.find(h => h.name === data.name);
    if (!hand) throw new Error('Unknown read');
    send(await hand.run(data.args, { allow: true, space: 'closed', gitWrite: false, network: false }, new AbortController().signal));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.cwd() === '/work')
  await serveBrief(process.stdin, process.stdout, '/work');
