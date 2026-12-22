// `cluster-mesh memory hook --cli <name>`, with the real local service. The
// program must load this module alone: the other commands are slower to load.
import { callLocal } from '../../workstation/local/client.js';
import { localServicePaths } from '../../workstation/local/paths.js';
import { runHookProgram } from './program.js';

/** Runs the hook, then ends the process: a call that is too late must not hold the CLI. */
export const runMemoryHook = async (args: readonly string[]): Promise<never> => {
  // A CLI that does not read the reply must not hold the process either.
  setTimeout(() => process.exit(0), Math.max(600, 1_950 - performance.now()));
  const { memoryStateDir } = localServicePaths(process.env, process.getuid?.() ?? -1);
  const text = await new Promise<string>((done) => {
    void runHookProgram(args, { stateDir: memoryStateDir, call: callLocal, env: process.env, stdin: process.stdin, write: done });
  });
  await new Promise<void>((done) => { process.stdout.on('error', () => done()).write(text, () => done()); });
  process.exit(0);
};
