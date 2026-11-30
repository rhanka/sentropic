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

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Defense-in-depth behind CORS: a same-site (but cross-origin) subdomain can
 * still EXECUTE a credentialed mutating request even when CORS withholds the
 * response (SameSite=Lax cookies are sent same-site). Reject mutating
 * http(s) requests whose Origin is present but not allowlisted. Requests
 * without an Origin header (server-to-server, curl) and non-http(s) origins
 * (extension schemes, which authenticate with bearer tokens) pass through.
 */
export function isForbiddenMutatingOrigin(
  method: string,
  origin: string | null | undefined,
  allowedOrigins: string[],
): boolean {
  if (!MUTATING_METHODS.has(method.toUpperCase())) return false;
  if (!origin) return false;
  if (!origin.startsWith('http://') && !origin.startsWith('https://')) return false;
  return !isOriginAllowed(origin, allowedOrigins);
}
