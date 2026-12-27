// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';

import { createPostgresSiteSessionRevocationStore, type SiteSessionRevocationPgClient } from '../src/site-login/index.js';

describe('PostgreSQL site session revocation store', () => {
  it('retains a tombstone while a reader behind the purger can still accept the cookie', async () => {
    const expiresAt = 10_000;
    let revoked = true;
    const query: SiteSessionRevocationPgClient['query'] = async (sql, values) => {
      if (sql.startsWith('DELETE') && Number(values[0]) >= expiresAt) revoked = false;
      return { rows: revoked && sql.startsWith('SELECT') ? [1] : [] };
    };
    const store = createPostgresSiteSessionRevocationStore({ query });
    await store.purgeExpired(expiresAt + 4_999);
    await expect(store.isRevoked('session-id')).resolves.toBe(true);
    await store.purgeExpired(expiresAt + 5_000);
    await expect(store.isRevoked('session-id')).resolves.toBe(false);
  });

  it('bounds the purge when the PostgreSQL query stalls', async () => {
    const pending = Promise.withResolvers<{ rows: [] }>();
    const store = createPostgresSiteSessionRevocationStore({ query: () => pending.promise });
    vi.useFakeTimers();
    try {
      const failed = vi.fn();
      void store.purgeExpired(10_000).catch(failed);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('timed out') }));
    } finally {
      pending.resolve({ rows: [] });
      vi.useRealTimers();
    }
  });

  it('accepts repeated revocation and preserves the first stored expiry', async () => {
    const storedExpiries = new Map<string | number, string | number>();
    const query = vi.fn<SiteSessionRevocationPgClient['query']>(async (sql, [id, expiry]) => {
      expect(sql).toMatch(/^INSERT INTO site_session_revocations \(site_session_id, expires_at_ms\)\s+VALUES \(\$1, \$2\)\s+ON CONFLICT \(site_session_id\) DO NOTHING$/);
      expect(sql).not.toMatch(/\bUPDATE\b/i);
      if (!storedExpiries.has(id)) storedExpiries.set(id, expiry);
      return { rows: [] };
    });
    const store = createPostgresSiteSessionRevocationStore({ query });
    await expect(store.revoke('session-id', 100.5)).resolves.toBeUndefined();
    await expect(store.revoke('session-id', 200)).resolves.toBeUndefined();
    expect(query.mock.calls.map(([, values]) => values)).toEqual([['session-id', 101], ['session-id', 200]]);
    expect(storedExpiries.get('session-id')).toBe(101);
  });

  it('checks the tombstone by ID and purges only rows through the supplied cutoff', async () => {
    const query = vi.fn<SiteSessionRevocationPgClient['query']>()
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
      .mockResolvedValue({ rows: [] });
    const store = createPostgresSiteSessionRevocationStore({ query }, { clockSkewSeconds: 0 });
    await expect(store.isRevoked('session-id')).resolves.toBe(true);
    await expect(store.isRevoked('missing-id')).resolves.toBe(false);
    await store.purgeExpired(100.5);
    expect(query.mock.calls).toEqual([
      ['SELECT 1 FROM site_session_revocations WHERE site_session_id = $1', ['session-id']],
      ['SELECT 1 FROM site_session_revocations WHERE site_session_id = $1', ['missing-id']],
      ['DELETE FROM site_session_revocations WHERE expires_at_ms <= $1', [100]],
    ]);
  });
});
