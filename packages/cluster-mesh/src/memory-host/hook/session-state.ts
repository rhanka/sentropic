// What a hook must remember between two events of one session: the folder it
// started in, because most CLIs give only the current one, and the prompts the
// CLI sends by itself. It stays on this machine, in a private file that names
// neither the CLI nor the session, and exists only for an enrolled folder.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivateFile, removePrivateFile, writePrivateFile } from '../paths.js';

export interface SessionState {
  readonly folder: string;
  /** A block has arrived. Until then, each message of the owner asks for it again. */
  readonly served?: boolean;
  /** The start was announced, for a CLI whose start event cannot carry the block. */
  readonly announced?: boolean;
  /** Digests of the scheduled prompts, never their text. */
  readonly scheduled?: readonly string[];
}
export interface SessionStore {
  read(cli: string, sessionId: string): SessionState | undefined;
  write(cli: string, sessionId: string, state: SessionState): void;
  remove(cli: string, sessionId: string): void;
}

const DAY_MS = 86_400_000;
const EXPIRY_MS = 30 * DAY_MS;
const FILE = /^[0-9a-f]{64}\.json(?:\.[0-9a-f]{16}\.tmp)?$/;

export const createSessionStore = (stateDir: string, now: Date): SessionStore => {
  const folder = join(stateDir, 'hook-sessions');
  const fileOf = (cli: string, sessionId: string): string =>
    join(folder, `${createHash('sha256').update(JSON.stringify([cli, sessionId])).digest('hex')}.json`);
  const ageOf = (file: string): number | undefined => {
    const known = lstatSync(file, { throwIfNoEntry: false });
    return known === undefined ? undefined : now.getTime() - known.mtimeMs;
  };
  const sweep = (): void => {
    for (const name of readdirSync(folder)) {
      const file = join(folder, name);
      if (FILE.test(name) && (ageOf(file) ?? 0) > EXPIRY_MS) removePrivateFile(stateDir, file);
    }
  };
  return {
    read(cli, sessionId) {
      const file = fileOf(cli, sessionId);
      const text = readPrivateFile(stateDir, file);
      if (text === null) return undefined;
      const age = ageOf(file) ?? 0;
      if (age > EXPIRY_MS) {
        removePrivateFile(stateDir, file);
        return undefined;
      }
      if (age > DAY_MS) utimesSync(file, now, now); // still in use
      try {
        const state = JSON.parse(text) as SessionState | null;
        return typeof state?.folder === 'string' ? state : undefined;
      } catch {
        return undefined;
      }
    },
    write(cli, sessionId, state) {
      const file = fileOf(cli, sessionId);
      const isNew = ageOf(file) === undefined;
      // Replaced as a whole, but not synced: a hook has no time for it, and a lost note only costs one session.
      writePrivateFile(stateDir, file, JSON.stringify(state), true);
      utimesSync(file, now, now);
      if (isNew) sweep();
    },
    remove: (cli, sessionId) => removePrivateFile(stateDir, fileOf(cli, sessionId)),
  };
};
