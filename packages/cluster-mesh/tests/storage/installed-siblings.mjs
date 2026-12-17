// Authorize the verified platform and same-PR contracts archives in the frozen installed-consumer registry.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadSiblings } from '../../../../scripts/ci/qualify-published-install.mjs';

const siblings = loadSiblings(dirname(process.env.CM_COMMENTS_SIBLINGS), {
  headSha: process.env.CLUSTER_MESH_HEAD_SHA,
});
const consumer = existsSync('package.json') ? JSON.parse(readFileSync('package.json')) : { private: true };
// The candidate declares @sentropic/mcp-platform and @sentropic/contracts at workspace versions that
// no registry carries before publication, so a verified sibling receipt supplies the installed bytes.
let authorized = 0;
for (const [name, slug] of [['@sentropic/mcp-platform', 'mcp-platform'], ['@sentropic/contracts', 'contracts']]) {
  const sibling = siblings.find((entry) => entry.name === name);
  if (!sibling) continue;
  const manifest = new URL(`../../../${slug}/package.json`, import.meta.url);
  if (sibling.version !== JSON.parse(readFileSync(manifest)).version) throw new Error(`${slug} candidate version mismatch`);
  consumer.overrides = { ...consumer.overrides, [name]: `file:${sibling.file}` };
  authorized += 1;
}
if (authorized) writeFileSync('package.json', JSON.stringify(consumer, null, 2) + '\n');
