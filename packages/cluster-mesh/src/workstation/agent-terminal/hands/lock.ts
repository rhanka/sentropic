// SPDX-License-Identifier: Apache-2.0
import { join } from 'node:path';
import { LockTimeoutError, withLock } from '../../shared/locks.js';
import { sessionDirectory } from '../session/store.js';
import { Refusal } from './folder.js';

/** Runs the writes of one call while no other stp writes in the same folder. */
export type Lock = <T>(work: () => T | Promise<T>, signal: AbortSignal) => Promise<T>;
export const unlocked: Lock = async (work) => work();

export const folderLock = (root: string, env: NodeJS.ProcessEnv): Lock => async (work, signal) => {
  try { return await withLock(join(sessionDirectory(root, env), 'files.lock'), work, { signal, timeoutMs: 35_000 }); }
  catch (error) {
    if (error instanceof LockTimeoutError) throw new Refusal('another stp is changing files in this folder: try again');
    throw error;
  }
};
