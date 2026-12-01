/**
 * Validate if origin is allowlisted for credentialed CORS.
 *
 * Credentialed CORS is exact-origin ONLY: a pattern containing a `*`
 * (e.g. `https://*.sent-tech.ca`, `chrome-extension://*`) NEVER matches.
 * There is no wildcard opt-in and no legacy fallback — an
 * attacker-controlled subdomain (Pages user content, present or future)
 * can never inherit credentialed access by pattern expansion.
 */
export function isOriginAllowed(origin: string, allowedOrigins: string[]): boolean {
  for (const pattern of allowedOrigins) {
    // Exact match only. Wildcard entries never match anything.
    if (pattern === origin) {
      return true;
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
