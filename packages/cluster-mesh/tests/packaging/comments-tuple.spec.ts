import { describe, expect, it } from 'vitest';
import { COMMENTS_RANGE, PROVIDER_CATALOG } from '../../src/modules/catalog.js';
import { satisfiesRange } from '../../src/modules/semver.js';
import { enabled, fixtureDir, nodeJson, trainVersion } from './helpers.js';

it('retains the supported Comments release lines in the module catalog', () => {
  expect(PROVIDER_CATALOG.comments.authPeers[0].range).toBe(COMMENTS_RANGE);
  for (const version of ['0.3.1', '0.4.0', '0.5.1', '0.6.0']) {
    expect(satisfiesRange(version, COMMENTS_RANGE), version).toBe(true);
  }
});

describe.skipIf(!enabled)('installed Comments tuple', () => {
  it('loads the Mesh module against the unchanged Comments root members from the packed pair', () => {
    const result = nodeJson(fixtureDir('selected'), `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { createClusterMeshModules } from '@sentropic/cluster-mesh';
      import { createAnnotationRevision, validateCapacityDescriptor, hashRecord } from '@sentropic/comments';
      const read = path => JSON.parse(readFileSync(path, 'utf8'));
      const lock = read('package-lock.json').packages;
      const mesh = lock['node_modules/@sentropic/cluster-mesh'];
      const comments = lock['node_modules/@sentropic/comments'];
      assert.match(mesh.resolved, /^file:/);
      assert.match(comments.resolved, /^file:/);
      for (const member of [createAnnotationRevision, validateCapacityDescriptor, hashRecord]) {
        assert.equal(typeof member, 'function');
      }
      const modules = createClusterMeshModules();
      const provider = await modules.load('comments');
      assert.equal(typeof provider.createCommentsModule, 'function');
      console.log(JSON.stringify({ mesh: mesh.version, comments: comments.version, peer: mesh.peerDependencies['@sentropic/comments'] }));
    `);
    expect(result).toEqual({ mesh: trainVersion('cluster-mesh'), comments: trainVersion('comments'), peer: COMMENTS_RANGE });
  });
});
