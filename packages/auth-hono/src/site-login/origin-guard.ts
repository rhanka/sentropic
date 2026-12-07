/**
 * Exact-origin check for every state-changing route (`POST`) and every WebSocket
 * upgrade. `Sec-Fetch-Site` is browser-asserted metadata and never suffices by
 * itself: only a byte-for-byte `Origin` header equal to the canonical public
 * origin is accepted. `null`, missing, parent and sibling origins are refused.
 */
export const verifyExactOrigin = (request: Request, publicOrigin: string): boolean => {
  const origin = request.headers.get('origin');
  if (origin === null) return false;
  return origin === publicOrigin && origin !== 'null';
};

/**
 * Same-origin relative path validator for post-ceremony redirects. Rejects
 * schemes, protocol-relative paths (`//evil`), backslashes, encoded separators
 * and control characters.
 */
export const sanitizeReturnTo = (candidate: string | null | undefined, fallback = '/'): string => {
  if (!candidate) return fallback;

  let decoded = candidate;
  for (let index = 0; index < 3; index += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return fallback;
    }
  }

  if (!decoded.startsWith('/')) return fallback;
  if (decoded.startsWith('//')) return fallback;
  if (decoded.includes('\\')) return fallback;
  if (/[\u0000-\u001f\u007f\s]/.test(decoded)) return fallback;
  if (/(^|\/)\.{1,2}(\/|$)/.test(decoded)) return fallback;

  return decoded;
};

/** Strict exact-path allowlist check used by `POST /auth/step-up`. */
export const isAllowedStepUpReturnPath = (candidate: string, allowed: readonly string[]): boolean =>
  sanitizeReturnTo(candidate, '\u0000') === candidate && allowed.includes(candidate);
