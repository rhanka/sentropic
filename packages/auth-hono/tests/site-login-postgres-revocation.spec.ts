import { describe, expect, it, vi } from 'vitest';

import { createPostgresSiteSessionRevocationStore, type SiteSessionRevocationPgClient } from '../src/site-login/index.js';

describe('PostgreSQL site session revocation store', () => {
  it('upserts only the ID and expiry and keeps the longest expiry on conflict', async () => {
    const query = vi.fn<SiteSessionRevocationPgClient['query']>().mockResolvedValue({ rows: [] });
    const store = createPostgresSiteSessionRevocationStore({ query });
    await store.revoke('session-id', 100.5);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/VALUES \(\$1, \$2\)\s+ON CONFLICT \(site_session_id\) DO UPDATE\s+SET expires_at_ms = GREATEST\(/),
      ['session-id', 101],
    );
  });

  it('checks the tombstone by ID and purges only rows through the supplied cutoff', async () => {
    const query = vi.fn<SiteSessionRevocationPgClient['query']>()
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
      .mockResolvedValue({ rows: [] });
    const store = createPostgresSiteSessionRevocationStore({ query });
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
