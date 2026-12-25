import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { tokens } from '../session/agent.js';
import { toolQueue } from './bridge.js';
import { box, bwrap, executable, login, privateHome, server, unavailable } from './codex-box.js';
import { codexEvents } from './codex-events.js';
import { historyItems } from './codex-policy.js';
import { exchange, lifetime } from './program.js';
import type { Program, Turn } from './turn.js';

const down = { state: 'down', note: unavailable } as const;
export const codex: Program = {
  provider: 'openai',
  owns: id => /(?:^|\/)(?:gpt|codex)(?:-|$)/i.test(id),
  rows: [{ id: 'gpt-6.2-sol', contextWindow: 128_000, maxOutput: null }],
  installed(env, folder) {
    try {
      const file = executable(env, folder);
      if (!file) return;
      if (process.platform !== 'linux') return down;
      const state = privateHome(env, folder);
      const args = box(file, state);
      // No unboxed probe or fallback. Test the actual mounts even before offering a sign-in command.
      if (spawnSync(bwrap, [...args, '--version'], { cwd: '/', env: {}, stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' }).status !== 0) return down;
      // Metadata only. Only the boxed program opens the login and reports its method before a turn.
      const auth = lstatSync(join(state, 'auth.json'), { throwIfNoEntry: false });
      if (!auth) return { state: 'login', note: 'Codex is not signed in for stp. Run ' + login(args) };
      if (!auth.isFile() || auth.nlink !== 1 || auth.uid !== process.getuid?.())
        return { state: 'down', note: 'Codex requires auth.json in the private stp home to be a regular file you own, '
          + 'without symbolic links or extra hard links.' };
      return { state: 'ready', note: 'Codex in a private sandbox. ChatGPT login checked at each turn.', run: turn => launch(args, turn) };
    } catch {
      return { state: 'down', note: 'Codex needs a private stp home outside this repository with mode 0700. '
        + 'The state base and its sentropic directory must be owned by you and writable only by you.' };
    }
  },
};

async function launch(args: string[], turn: Turn) {
  const items = historyItems(turn.linkedHistory);
  const bytes = Buffer.byteLength(JSON.stringify([items, turn.system, turn.prompt, turn.tools]));
  if (tokens(bytes) + turn.maxTokens > turn.model.contextWindow)
    throw new Error('The conversation is too long for this program. Use /clear for a new conversation.');
  const life = lifetime(turn), tools = toolQueue(turn, life.signal, life.fail);
  let stdin: Writable;
  const events = codexEvents(turn, tools, items, message => stdin.write(JSON.stringify(message) + '\n'), () => stdin.end());
  try {
    return await exchange(life, {
      file: bwrap, args: [...args, ...server], cwd: '/', env: {}, unavailable, ...events,
      start(input) { stdin = input; events.start(); }, revoke: tools.revoke,
    });
  } finally {
    life.close();
    await tools.drain();
  }
}
