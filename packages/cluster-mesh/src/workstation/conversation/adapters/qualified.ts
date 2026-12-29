// SPDX-License-Identifier: Apache-2.0

import type { Binding, Cli } from './contract.js';

/** The exact versions whose process, files and records the readers were tested with. */
const tested: Partial<Record<Cli, string>> = {
  codex: '0.177.1',
  vibe: '3.2.7',
  muse: '1.5.5-R11585.1',
  agy: '1.6.4',
};

/**
 * The reader found this conversation in the live process of the terminal, so no
 * launch evidence is needed. This is not a grant: the caller first compares the
 * binding with the digest of the owner's agreement.
 */
export function provenHere(binding: Binding): boolean {
  return tested[binding.cli] === binding.version;
}
