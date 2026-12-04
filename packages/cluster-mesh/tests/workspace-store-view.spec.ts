import { expect, it } from 'vitest';
import { planWorkspaceStoreViewV1 as plan, verifyWorkspaceStoreRebuildsV1 as verify } from '../src/workspace-store/index.js';
import type { WorkspaceStoreReceiptV1 } from '../src/workspace-store/receipt.js';

it('should resolve a workspace peer and its reverse dependents by installed path', () => {
  const result = plan({
    'node_modules/@test/peer': { link: true, resolved: 'packages/peer' },
    'packages/peer': { name: '@test/peer', version: '1' },
    'node_modules/consumer': { version: '2', peerDependencies: { '@test/peer': '*' } },
    'node_modules/parent': { version: '3', dependencies: { consumer: '*' } },
    'node_modules/tarball': { version: '1', resolved: 'file:tarball.tgz' },
    'node_modules/other': { version: '4', dependencies: { consumer: '*' } },
    'node_modules/other/node_modules/consumer': { version: '1' },
  });
  expect(result.workspaceLinks).toEqual({ '@test/peer': 'packages/peer' });
  expect(result.workspaceClosure).toEqual([
    { name: 'consumer', path: 'consumer', version: '2' },
    { name: 'parent', path: 'parent', version: '3' },
    { name: 'tarball', path: 'tarball', version: '1' },
  ]);
});

it('should name the required rebuild that the receipt skipped', () => {
  const script: WorkspaceStoreReceiptV1['installScripts'][number] = {
    name: 'native-addon', path: 'parent/node_modules/native-addon', version: '1',
    disposition: 'skipped', reason: 'fixture policy',
  };
  expect(() => verify([script], [script.path])).toThrow(/native-addon.*fixture policy/);
  expect(() => verify([{ ...script, disposition: 'rebuilt', recipeId: 'native-v1' }], [script.path])).not.toThrow();
});
