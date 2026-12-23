import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Hand, HandResult, Verdict } from '../../../../src/workstation/agent-terminal/types.js';

const made: string[] = [];
export const cleanScratch = (): void => { while (made.length > 0) rmSync(made.pop()!, { recursive: true, force: true }); };

/** Memory: a test that writes to the disk waits for every other program that writes. No program can start there. */
export const MEMORY = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();

export function scratch(files: Readonly<Record<string, string>> = {}, where = tmpdir()): { base: string; root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(where, 'stp-hands-')));
  made.push(base);
  const root = join(base, 'repository'), home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return { base, root, home };
}

export const yes: Verdict = { allow: true, space: 'closed', network: false, gitWrite: false };
export const never = (): AbortSignal => new AbortController().signal;

/** Shows then runs, as the loop host does. A refusal ends the call. */
export async function call(hand: Hand, args: object, verdict: Verdict = yes, signal = never()): Promise<HandResult> {
  const preview = await hand.preview(args);
  return preview.refusal === undefined ? hand.run(args, verdict, signal) : { status: 'error', text: preview.refusal, truncated: false };
}

/**
 * Stands for bwrap where the kernel does not let a container make a closed space: it writes its arguments, then runs
 * the program. `first` is a shell line that sets the pid of the first process of the space. It protects nothing; the protections are proven by `closed-space-host-proof.mjs`.
 */
export function fakeBwrap(base: string, overlay = true, first = ''): { bwrap: string; argsFile: string } {
  const bwrap = join(base, 'bwrap'), argsFile = join(base, 'bwrap-args');
  writeFileSync(bwrap, `#!/bin/sh
[ "$1" = --help ] && { echo '${overlay ? '--tmp-overlay DEST' : ''}'; exit; }
for a in "$@"; do printf '%s\\n' "$a"; done > '${argsFile}'
while [ "$1" != -- ]; do if [ "$1" = --chdir ]; then cd "$2"; shift; fi; shift; done
shift
${first || 'first=$$'}
printf '{ "child-pid": %s }\\n' "$first" >&3
"$@" 3>&-
code=$?
printf '{ "exit-code": %s }\\n' "$code" >&3
exit "$code"
`);
  chmodSync(bwrap, 0o755);
  return { bwrap, argsFile };
}
