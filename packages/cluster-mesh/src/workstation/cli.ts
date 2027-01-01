#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runLocalCli, type LocalCliDeps } from './local/cli.js';

export function runWorkstationCli(argv: readonly string[], overrides: Partial<LocalCliDeps> = {}): Promise<number> {
  return runLocalCli(argv, {
    ...overrides,
    accounts: async (args, deps) => (await import('./seat-usage/command.js')).runAccounts(args, deps),
  });
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runWorkstationCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
