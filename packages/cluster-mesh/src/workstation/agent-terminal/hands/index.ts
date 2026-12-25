import type { Hand } from '../types.js';
import { createClosedSpace, type ClosedSpaceOptions } from './closed-space.js';
import { createBashHand } from './bash.js';
import { createCreateHand, createEditHand } from './editing.js';
import { openFolder } from './folder.js';
import { createGitHand } from './git.js';
import { createListHand, createReadHand, createSearchHand, type ReadLedger } from './reading.js';

export interface HandsOptions {
  /** Root of the repository. A folder that holds the home of the owner is refused. */
  readonly folder: string;
  /** False when nobody can answer (`-p`, no terminal, inside another agent): ephemeral bash and read-only tools. */
  readonly canAsk: boolean;
  /** Refuses hard links too, for a session that reads without a question. */
  readonly single?: boolean;
  readonly closedSpace?: ClosedSpaceOptions;
}

export interface Hands {
  readonly hands: readonly Hand[];
  /** Real path of the folder. */
  readonly root: string;
}

/** The tools of one session on one folder. Throws only when the folder itself is refused. */
export function createHands(options: HandsOptions): Hands {
  const folder = openFolder(options.folder, options.closedSpace?.home, options.single), ledger: ReadLedger = new Map();
  const closedSpace = createClosedSpace(folder, options.closedSpace);
  const reading = [createListHand(folder), createReadHand(folder, ledger), createSearchHand(folder), createGitHand(folder, closedSpace), createBashHand(folder, options.closedSpace)];
  const acting = options.canAsk
    ? [createEditHand(folder, ledger), createCreateHand(folder, ledger)] : [];
  return { hands: [...reading, ...acting], root: folder.root };
}

export { cleanOutput, makeVisible, maskText } from './text.js';
