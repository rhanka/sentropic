/**
 * Validate if origin matches allowed patterns.
 *
 * Credentialed CORS is exact-origin ONLY by default: a pattern containing a
 * `*` host wildcard (e.g. `https://*.sent-tech.ca`) or a non-https scheme
 * wildcard (e.g. `chrome-extension://*`) never matches unless the caller
 * passes the explicit opt-in `{ allowWildcardHosts: true }`. Production
 * never sets that opt-in, so an attacker-controlled subdomain (Pages user
 * content, present or future) can never inherit credentialed access.
 */
export interface OriginCheckOptions {
  allowWildcardHosts?: boolean;
}

export function isOriginAllowed(origin: string, allowedOrigins: string[], options: OriginCheckOptions = {}): boolean {
  for (const pattern of allowedOrigins) {
    // Exact match
    if (pattern === origin) {
      return true;
    }

    // Wildcard match only with the explicit opt-in (never set in production).
    if (options.allowWildcardHosts && pattern.includes('*')) {
      const regexPattern = pattern
        .replace(/\./g, '\\.')  // Escape dots
        .replace(/\*/g, '.*');  // Replace * with .*
      const regex = new RegExp(`^${regexPattern}$`);
      if (regex.test(origin)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parse allowed origins from comma-separated string
 */
export function parseAllowedOrigins(originsString: string): string[] {
  return originsString.split(',').map(o => o.trim()).filter(o => o.length > 0);
}

/* NOTE (30/11 follow-up): a global server-side Origin guard was prototyped here
 * and reverted in this PR: it broke legitimate contracted flows (GitHub-App
 * public-mount enroll POSTs with a synthetic test origin, the revocation
 * route's own 403+no-store origin contract, and the IdP screen-smoke
 * same-origin POSTs). A guard needs per-route allowlisting design — see the
 * PR report follow-ups. Exact-origin CORS enforcement above is the fix. */
