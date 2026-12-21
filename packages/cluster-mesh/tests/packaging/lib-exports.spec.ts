import { describe, expect, it } from 'vitest';
import { enabled, fixtureDir, nodeJson, TSC_CASES, tsc } from './helpers.js';

const CONSUMER_TYPES = `
import { validateStorageScope, type StorageScope } from '@sentropic/cluster-mesh/storage';
import { LiveSqliteSlocStore, type LiveSlocStorePort, type SlocCoverageState } from '@sentropic/cluster-mesh/live';
type IsAny<T> = 0 extends 1 & T ? true : false;
type NotAny<T> = IsAny<T> extends true ? never : T;
const scope: NotAny<StorageScope> = { tenantId: 't1', workspaceId: 'w1' };
export const check = validateStorageScope(scope);
export const storeClass: NotAny<typeof LiveSqliteSlocStore> = LiveSqliteSlocStore;
export type Ports = [NotAny<LiveSlocStorePort>, NotAny<SlocCoverageState>];
`;

describe.skipIf(!enabled)('packed ./live and ./storage exports', () => {
  it('resolves ./live and ./storage validateStorageScope at runtime in bare consumer', () => {
    const result = nodeJson<{ liveHasSloc: boolean; storageOk: boolean }>(
      fixtureDir('bare'),
      `
      import { LiveSqliteSlocStore } from '@sentropic/cluster-mesh/live';
      import { validateStorageScope } from '@sentropic/cluster-mesh/storage';
      console.log(JSON.stringify({
        liveHasSloc: typeof LiveSqliteSlocStore === 'function',
        storageOk: validateStorageScope({ tenantId: 't1', workspaceId: 'w1' }).ok,
      }));
      `,
    );
    expect(result).toEqual({ liveHasSloc: true, storageOk: true });
  });

  it.each(TSC_CASES)('type-checks ./live and StorageScope in bare consumer (%o)', (options) => {
    const run = tsc(fixtureDir('bare'), 'lib-exports', CONSUMER_TYPES, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });
});
