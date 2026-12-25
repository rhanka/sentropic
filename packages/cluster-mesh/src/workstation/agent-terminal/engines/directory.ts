import { lstatSync, mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** The session store already created the private state root. Never let net truncate a socket name. */
export function turnDirectory(env: NodeJS.ProcessEnv) {
  const base = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(env.HOME || homedir(), '.local/state');
  const uid = process.getuid?.();
  for (const root of [env.XDG_RUNTIME_DIR, join(base, 'sentropic/stp'), '/run/user/' + uid]) {
    if (!root || !isAbsolute(root) || Buffer.byteLength(join(root, 'stp-XXXXXX/rpc')) > 107) continue;
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat?.isDirectory() && stat.uid === uid && !(stat.mode & 0o077))
      return mkdtempSync(join(root, 'stp-'));
  }
  throw new Error('No short private folder for the tool socket. Set XDG_RUNTIME_DIR to a short directory you own with mode 0700.');
}
