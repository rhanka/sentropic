// SPDX-License-Identifier: Apache-2.0
import type { Hand } from '../types.js';
import { createClosedSpace, type ClosedSpaceOptions } from './closed-space.js';
import { createBashHand } from './bash.js';
import type { BashPackage } from './bash-port.js';
import { createCommandHand } from './command.js';
import { createCreateHand, createEditHand } from './editing.js';
import { openFolder } from './folder.js';
import { folderLock } from './lock.js';
import { createGitHand } from './git.js';
import { createListHand, createReadHand, createSearchHand, type ReadLedger } from './reading.js';

export interface HandsOptions {
  /** Root of the repository. A folder that holds the home of the owner is refused. */
  readonly folder: string;
  /** Whether the session has the tools that can change the repository. */
  readonly canAct: boolean;
  /** Refuses hard links too, for a session that reads without a question. */
  readonly single?: boolean;
  readonly closedSpace?: ClosedSpaceOptions;
  readonly bash?: BashPackage;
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
  const reading = [createListHand(folder), createReadHand(folder, ledger), createSearchHand(folder), createGitHand(folder, closedSpace)];
  const { bash, canAct } = options, lock = folderLock(folder.root, options.closedSpace?.env ?? process.env);
  if (bash) reading.push(createBashHand(folder, options.closedSpace, async () => bash, canAct ? { ledger, lock } : undefined));
  const acting = canAct
    ? [createEditHand(folder, ledger, lock), createCreateHand(folder, ledger, lock), createCommandHand(folder.root, closedSpace, options.closedSpace?.env?.PATH, lock)] : [];
  return { hands: [...reading, ...acting], root: folder.root };
}

export { cleanOutput, makeVisible, maskText } from './text.js';
