// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { metafile } = await build({
  entryPoints: ['apps/games/src/main.ts'],
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  outfile: 'dist/main.mjs',
  metafile: true,
});
const inputs = Object.keys(metafile.inputs);
const allowed = /^(?:apps\/games\/src\/|packages\/auth-hono\/src\/(?:site-login\/|oauth\/(?:confidential-client|crypto-utils)\.ts$)|packages\/cluster-mesh\/src\/feedbacks\/)/u;
assert.ok(inputs.includes('apps/games/src/main.ts'));
assert.ok(inputs.every((path) => allowed.test(path)), 'Unexpected code in the Games bundle');
