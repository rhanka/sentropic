#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pagesUsage = '\n  pages login|mcp|publish <path>      Pages sign-in, stdio MCP, and private local publication';

export async function runClusterMeshCli(
  argv: readonly string[],
  out = (line: string): void => { process.stdout.write(`${line}\n`); },
  err = (line: string): void => { process.stderr.write(`${line}\n`); },
): Promise<number> {
  if (argv[0] === 'pages') {
    try {
      const { runPagesCli } = await import('./pages/cli.js');
      return await runPagesCli(argv.slice(1), out, err);
    } catch {
      err('Pages command failed.');
      return 1;
    }
  }
  const { runLocalCli } = await import('./local/cli.js');
  return runLocalCli(argv, { out, err, usageSuffix: pagesUsage });
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runClusterMeshCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
