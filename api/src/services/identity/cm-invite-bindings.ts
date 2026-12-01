/** Product entry bindings for the platform invitation route (r5 N10).
 * `INVITE_PRODUCT_BINDINGS_JSON` = [{clientId, entryUrl}], owned by Sentropic.
 * `entryUrl` is the product's bound entry address with `{id}` exactly once in
 * its path and no query, fragment or credentials. Absent, invalid or any
 * malformed entry binds nothing: default deny. */

export interface InviteProductBinding {
  readonly entryUrl: string;
}

const MAX_BINDINGS = 16;
const FIELDS = 'clientId,entryUrl';
const ID_PLACEHOLDER = '{id}';

const countOccurrences = (value: string, marker: string): number =>
  value.split(marker).length - 1;

// Raw-string validation: the WHATWG URL parser percent-encodes `{` and `}`,
// so the `{id}` placeholder is checked before any parsing.
const isBindingUrl = (raw: string): boolean => {
  if (!raw.startsWith('https://')) return false;
  const rest = raw.slice('https://'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return false;
  const authority = rest.slice(0, slash);
  const path = rest.slice(slash);
  if (authority === '' || authority.includes('@')) return false;
  if (path.includes('?') || path.includes('#')) return false;
  return countOccurrences(path, ID_PLACEHOLDER) === 1;
};

export function parseInviteProductBindings(raw: string | undefined): ReadonlyMap<string, InviteProductBinding> {
  const none = new Map<string, InviteProductBinding>();
  let entries: unknown;
  try { entries = JSON.parse(raw ?? ''); } catch { return none; }
  if (!Array.isArray(entries) || entries.length > MAX_BINDINGS) return none;
  const bindings = new Map<string, InviteProductBinding>();
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Object.keys(entry).sort().join() !== FIELDS) return none;
    const { clientId, entryUrl } = entry as Record<string, unknown>;
    if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 256
      || bindings.has(clientId) || typeof entryUrl !== 'string' || !isBindingUrl(entryUrl)) return none;
    bindings.set(clientId, Object.freeze({ entryUrl }));
  }
  return bindings;
}
