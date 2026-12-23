import type { Hand } from '../types.js';
import { createClosedSpace, type ClosedSpaceOptions } from './closed-space.js';
import { createCommandHand, type CommandOptions } from './command.js';
import { createCreateHand, createEditHand } from './editing.js';
import { openFolder } from './folder.js';
import { createGitHand } from './git.js';
import { createListHand, createReadHand, createSearchHand, type ReadLedger } from './reading.js';

export interface HandsOptions {
  /** Root of the repository. A folder that holds the home of the owner is refused. */
  readonly folder: string;
  /** False when nobody can answer (`-p`, no terminal, inside another agent): list, read, search and git only. */
  readonly canAsk: boolean;
  /** Refuses hard links too, for a session that reads without a question. */
  readonly single?: boolean;
  readonly closedSpace?: ClosedSpaceOptions;
  readonly command?: Omit<CommandOptions, 'closedSpace'>;
}

export interface Hands {
  readonly hands: readonly Hand[];
  /** Real path of the folder. */
  readonly root: string;
  /** Null when commands can run; otherwise the reason for the status line. */
  commandsMissing(): Promise<string | null>;
}

/** The tools of one session on one folder. Throws only when the folder itself is refused. */
export function createHands(options: HandsOptions): Hands {
  const folder = openFolder(options.folder, options.closedSpace?.home, options.single), ledger: ReadLedger = new Map();
  const closedSpace = createClosedSpace(folder, options.closedSpace);
  // Known before the first question: the first look at a large folder takes seconds.
  void closedSpace.missing();
  const reading = [createListHand(folder), createReadHand(folder, ledger), createSearchHand(folder), createGitHand(folder, closedSpace)];
  const acting = options.canAsk
    ? [createEditHand(folder, ledger), createCreateHand(folder, ledger), createCommandHand(folder, { ...options.command, closedSpace })] : [];
  return { hands: [...reading, ...acting], root: folder.root, commandsMissing: () => closedSpace.missing() };
}

export { cleanOutput, makeVisible, maskText } from './text.js';
