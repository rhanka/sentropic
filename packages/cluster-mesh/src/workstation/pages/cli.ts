// SPDX-License-Identifier: Apache-2.0

import { homedir } from 'node:os';
import { join } from 'node:path';
import { SENTROPIC_ENVIRONMENTS } from '../enrolment-client/publish-config.js';
import { SentropicPublishError } from '../enrolment-client/publish-errors.js';
import { PagesClient, PagesError } from './client.js';

const USAGE = 'Usage: cluster-mesh pages login | mcp | publish <html-file-or-site-directory>';

export async function runPagesCli(
  argv: readonly string[],
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const [command, source] = argv;
  const { issuer, mcpUrl: resource } = SENTROPIC_ENVIRONMENTS.prod;
  const client = new PagesClient({
    issuer, resource,
    authDir: join(homedir(), '.local', 'state', 'cluster-mesh-pages'),
  });
  try {
    if (command === 'login' && argv.length === 1) {
      await client.login((url) => err(`Open this URL in your browser to sign in to Pages:\n${url}`));
      out('Signed in to Pages.');
    } else if (command === 'mcp' && argv.length === 1) {
      await (await import('./stdio.js')).startPagesStdio(client);
    } else if (command === 'publish' && argv.length === 2 && source) {
      out(JSON.stringify(await (await import('./publish.js')).publishPrivate(client, source)));
    } else {
      err(USAGE);
      return 2;
    }
    return 0;
  } catch (error) {
    const message = error instanceof PagesError ? error.message
      : error instanceof SentropicPublishError ? `Pages OAuth failed (${error.code}).` : 'Pages command failed.';
    err(message);
    return 1;
  }
}
