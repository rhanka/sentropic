import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LiveSqliteSlocStore } from '../src/live/index.js';
import { validateStorageScope, type StorageScope } from '../src/storage/index.js';

const PKG_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

describe('cluster-mesh lib exports (0.44.0)', () => {
  it('re-exports StorageScope and validateStorageScope from ./storage', () => {
    const scope: StorageScope = { tenantId: 't1', workspaceId: 'w1' };
    expect(validateStorageScope(scope)).toEqual({ ok: true, errors: [] });
    expect(validateStorageScope({ tenantId: '', workspaceId: 'w1' }).ok).toBe(false);
  });

  it('exports ./live matching ./engram-live and exposing sloc store', () => {
    const manifest = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as {
      version: string;
      exports: Record<string, { types: string; import: string }>;
    };
    expect(manifest.version).toBe('0.44.0');
    expect(manifest.exports['./live']).toEqual(manifest.exports['./engram-live']);
    expect(manifest.exports['./live']).toEqual({
      types: './dist/live/index.d.ts',
      import: './dist/live/index.js',
    });
    expect(typeof LiveSqliteSlocStore).toBe('function');
  });
});
