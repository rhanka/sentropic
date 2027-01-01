#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { checkNodeRuntimeVersion } from '../lane-pilot/runtime-pin.js';

const node = checkNodeRuntimeVersion();
if (!node.ok) {
  process.stderr.write(`stp: ${node.reason}\n`);
  process.exitCode = 1;
} else {
  const { runStp } = await import('./index.js');
  // Everything is closed here; a handle left open by a library must not keep the terminal.
  process.exit(await runStp(process.argv.slice(2)));
}
