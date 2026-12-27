// Authorize verified transitive archives in the frozen installed-consumer registry.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadSiblings } from '../../../../scripts/ci/qualify-published-install.mjs';

const siblings = loadSiblings(dirname(process.env.CM_COMMENTS_SIBLINGS), {
  headSha: process.env.CLUSTER_MESH_HEAD_SHA,
});
for (const slug of ['mcp-platform', 'contracts', 'events']) {
  const sibling = siblings.find((entry) => entry.name === `@sentropic/${slug}`);
  if (!sibling) continue;
  const manifest = new URL(`../../../${slug}/package.json`, import.meta.url);
  if (sibling.version !== JSON.parse(readFileSync(manifest)).version) throw new Error(`${slug} candidate version mismatch`);
  const consumer = existsSync('package.json') ? JSON.parse(readFileSync('package.json')) : { private: true };
  consumer.overrides = { ...consumer.overrides, [sibling.name]: `file:${sibling.file}` };
  writeFileSync('package.json', JSON.stringify(consumer, null, 2) + '\n');
}
