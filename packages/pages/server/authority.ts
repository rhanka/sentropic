// Authority (Host) parsing for the single-listener dispatcher (annex 5.2).
// Returns the normalized hostname, or null when the request must be refused
// before any module code runs. Host ownership selection itself stays with
// the library selector consumed by H-4b; this file only normalizes.

// Status the dispatcher answers for a refusal (DS-2, DS-6).
export const REFUSED_AUTHORITY_STATUS = 421;

const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function parseAuthority(distinctHost: readonly string[] | undefined): string | null {
  if (!distinctHost || distinctHost.length !== 1) return null;
  let authority = distinctHost[0].toLowerCase();
  if (authority.endsWith(':443')) authority = authority.slice(0, -4);
  else if (authority.includes(':')) return null;
  if (authority.length === 0 || authority.length > 253) return null;
  const labels = authority.split('.');
  if (labels.some((label) => !labelPattern.test(label))) return null;
  if (labels.length === 4 && labels.every((label) => /^[0-9]+$/.test(label))) return null;
  return authority;
}
