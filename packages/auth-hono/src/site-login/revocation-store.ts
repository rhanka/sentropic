import type { SiteSessionRevocationStore } from './types.js';

export const createMemorySiteSessionRevocationStore = (now: () => number): SiteSessionRevocationStore => {
  const revokedUntil = new Map<string, number>();
  return {
    async revoke(siteSessionId, expiresAt) {
      const cutoff = now();
      for (const [id, expiry] of revokedUntil) {
        if (expiry <= cutoff) revokedUntil.delete(id);
      }
      revokedUntil.set(siteSessionId, Math.max(expiresAt, revokedUntil.get(siteSessionId) ?? 0));
    },
    async isRevoked(siteSessionId) {
      return (revokedUntil.get(siteSessionId) ?? 0) > now();
    },
  };
};
