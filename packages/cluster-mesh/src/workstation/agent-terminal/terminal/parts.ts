// SPDX-License-Identifier: Apache-2.0
import type { Conductor } from '../conductor/index.js';
import type { Memory } from '../memory/index.js';
import type { Messages } from '../messages/index.js';
import type { Models } from '../models/index.js';
import type { Loop, ModelRow, Session, SessionStore } from '../types.js';
import type { Keyboard } from './keyboard.js';
import type { Output, PlainScreen } from './screen.js';

/** What the assembly gives to the terminal. */
export interface TerminalParts {
  readonly version: string;
  /** Real path of the repository root. */
  readonly folder: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Private folder of stp: `~/.local/state/sentropic/stp`. */
  readonly stateDir: string;
  readonly screen: PlainScreen;
  /** Hides the known forms of secrets, in what leaves for another session. */
  readonly mask: (text: string) => string;
  /** Where the answer of `-p` goes, alone. */
  readonly answer: Output;
  /** Null without a terminal. */
  readonly keyboard: Keyboard | null;
  /** Why the owner is not known to be here, for example inside another agent. stp then only reads and searches. */
  readonly absent: string | null;
  readonly sandboxedShell?: boolean;
  readonly offlineBash?: boolean;
  readonly store: SessionStore;
  readonly models: Models;
  /** `provider` gives the provider of the present model. */
  readonly memory: ((provider: () => string) => Memory) | null;
  readonly messages: Messages | null;
  /** For `--conductor` only. It needs the messages. */
  readonly conductor?: Conductor | null;
  readonly openLoop: (options: { session: Session; model: ModelRow; memory: Memory | null; instructions?: readonly string[] }) => Loop;
  readonly branch: () => string | null;
}
