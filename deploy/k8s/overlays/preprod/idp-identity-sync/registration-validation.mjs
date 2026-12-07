// Registration contract v1 — client-map key only (prod-to-preprod identity
// sync). Pure module: no I/O, no cluster access, so the CI selftest exercises
// it with synthetic identifiers only. Normative contract: each app owns one
// pre-created ConfigMap `idp-registration-<owner-id>` in the registrations
// namespace; the collector discovers them by label and aggregates the
// client maps deterministically.
export class RegistrationError extends Error {
  constructor(code, message) { super(message ?? code); this.name = 'RegistrationError'; this.code = code; }
}
export const REGISTRATION_NAMESPACE = 'sentropic-idp-sync-registrations';
export const CLIENT_MAP_LABEL = 'sentropic.io/idp-client-map';
export const CLIENT_MAP_LABEL_VALUE = 'true';
export const OWNER_ANNOTATION = 'sentropic.io/registration-owner';
export const VERSION_ANNOTATION = 'sentropic.io/registration-version';
export const REGISTRATION_VERSION = '1';
export const CLIENT_MAP_KEY = 'client-map.csv';
export const CLIENT_MAP_HEADER = 'prod_client_id,preprod_client_id';
// Platform-owned authorization policy (design §2.2, scoped to the client map):
// one ConfigMap in the registrations namespace, excluded from the registration
// selector, carrying one exact owner/prod/preprod triple per authorized row.
export const AUTHORITY_CONFIGMAP = 'registration-authority';
export const AUTHORITY_KEY = 'client-map-authority.csv';
export const AUTHORITY_HEADER = 'owner_id,prod_client_id,preprod_client_id';
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const REGISTRATION_NAME_PATTERN = /^idp-registration-([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;
export const KUBE_ROOT_CA = 'kube-root-ca.crt';
// Limits (design §2.3): bounded discovery, bounded rows, bounded bytes.
export const MAX_REGISTRATIONS = 64;
export const MAX_CLIENT_MAP_ROWS = 1024;
export const MAX_SOURCE_BYTES = 32 * 1024;
export const MAX_COMBINED_BYTES = 512 * 1024;

// Validates one discovered ConfigMap's registration metadata and returns the
// ownership identity. Schema/metadata problems are `registration_source_invalid`;
// a zero-byte data key is already an invalid client map.
export function validateRegistration(cm, namespace = REGISTRATION_NAMESPACE) {
  const meta = cm?.metadata ?? {};
  const nameMatch = REGISTRATION_NAME_PATTERN.exec(meta.name ?? '');
  if (!nameMatch || meta.namespace !== namespace) throw new RegistrationError('registration_source_invalid', 'registration name or namespace invalid');
  const owner = nameMatch[1];
  if (meta.labels?.[CLIENT_MAP_LABEL] !== CLIENT_MAP_LABEL_VALUE) throw new RegistrationError('registration_source_invalid', 'discovery label missing');
  if (meta.annotations?.[OWNER_ANNOTATION] !== owner) throw new RegistrationError('registration_source_invalid', 'owner annotation must match the registration name');
  if (meta.annotations?.[VERSION_ANNOTATION] !== REGISTRATION_VERSION) throw new RegistrationError('registration_source_invalid', 'unsupported registration version');
  const data = cm.data?.[CLIENT_MAP_KEY];
  if (typeof data !== 'string') throw new RegistrationError('registration_source_invalid', 'client-map.csv key missing');
  if (data.length === 0) throw new RegistrationError('client_map_invalid', 'zero-byte client map');
  if (Buffer.byteLength(data, 'utf8') > MAX_SOURCE_BYTES) throw new RegistrationError('registration_limit_exceeded', 'source payload limit exceeded');
  return { name: meta.name, owner, resourceVersion: meta.resourceVersion ?? '' };
}

// Parses one client-map.csv payload. UTF-8, LF or CRLF, no BOM, no quoting, no
// whitespace padding, no embedded newlines; exact header; two identifier
// columns per row. Any violation is `client_map_invalid`.
export function parseClientMapCsv(text) {
  if (text.charCodeAt(0) === 0xFEFF) throw new RegistrationError('client_map_invalid', 'BOM rejected');
  if (text.includes('"')) throw new RegistrationError('client_map_invalid', 'quoting rejected');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) throw new RegistrationError('client_map_invalid', 'missing header');
  const rows = [];
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (index === 0) {
      if (line !== CLIENT_MAP_HEADER) throw new RegistrationError('client_map_invalid', 'header must be exactly prod_client_id,preprod_client_id');
      continue;
    }
    if (line === '') throw new RegistrationError('client_map_invalid', 'blank row');
    const fields = line.split(',');
    if (fields.length !== 2 || !CLIENT_ID_PATTERN.test(fields[0]) || !CLIENT_ID_PATTERN.test(fields[1]))
      throw new RegistrationError('client_map_invalid', 'row must be two valid client identifiers');
    rows.push({ prod: fields[0], preprod: fields[1] });
  }
  return rows;
}

// Parses the platform-owned authority CSV. Same encoding rules as a client
// map; the header is exactly owner_id,prod_client_id,preprod_client_id and
// duplicate triples are invalid. Any violation is `registration_unauthorized`:
// the authority is platform-written, so a malformed one must fail closed.
export function parseAuthorityCsv(text) {
  if (typeof text !== 'string' || text.length === 0) throw new RegistrationError('registration_unauthorized', 'authority key missing or empty');
  if (text.charCodeAt(0) === 0xFEFF) throw new RegistrationError('registration_unauthorized', 'BOM rejected');
  if (text.includes('"')) throw new RegistrationError('registration_unauthorized', 'quoting rejected');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) throw new RegistrationError('registration_unauthorized', 'missing header');
  const rows = new Set(); const owners = new Set();
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (index === 0) {
      if (line !== AUTHORITY_HEADER) throw new RegistrationError('registration_unauthorized', 'authority header must be exactly owner_id,prod_client_id,preprod_client_id');
      continue;
    }
    if (line === '') throw new RegistrationError('registration_unauthorized', 'blank authority row');
    const fields = line.split(',');
    if (fields.length !== 3 || !CLIENT_ID_PATTERN.test(fields[0]) || !CLIENT_ID_PATTERN.test(fields[1]) || !CLIENT_ID_PATTERN.test(fields[2]))
      throw new RegistrationError('registration_unauthorized', 'authority row must be three valid identifiers');
    const triple = fields.join(',');
    if (rows.has(triple)) throw new RegistrationError('registration_unauthorized', 'duplicate authority row');
    rows.add(triple); owners.add(fields[0]);
  }
  return { rows, owners };
}

// Authorizes every registration row against the platform authority: the owner
// (from the registration annotation) must be listed and each (owner, prod,
// preprod) triple must match an authority row exactly. Any mismatch is
// `registration_unauthorized` and fails the whole collection — no partial map.
export function authorizeClientMaps(entries, authority) {
  for (const entry of entries) {
    if (!authority.owners.has(entry.owner)) throw new RegistrationError('registration_unauthorized', 'registration owner is not authorized');
    for (const row of entry.rows)
      if (!authority.rows.has(`${entry.owner},${row.prod},${row.preprod}`))
        throw new RegistrationError('registration_unauthorized', 'registration row is outside the platform authority');
  }
}

// Aggregates validated per-source entries into the canonical row set. Sources
// are sorted by name so the concatenation is deterministic regardless of the
// API response order; prod IDs and preprod targets must be unique across ALL
// sources (identical duplicate rows are errors too — no last-writer-wins).
export function aggregateClientMaps(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const rows = [];
  const seenProd = new Set(); const seenPreprod = new Set();
  let totalRows = 0; let totalBytes = 0;
  for (const entry of sorted) {
    totalRows += entry.rows.length; totalBytes += entry.bytes;
    for (const row of entry.rows) {
      if (seenProd.has(row.prod) || seenPreprod.has(row.preprod)) throw new RegistrationError('client_map_duplicate', 'duplicate prod id or preprod target across sources');
      seenProd.add(row.prod); seenPreprod.add(row.preprod);
      rows.push(row);
    }
  }
  if (totalRows > MAX_CLIENT_MAP_ROWS || totalBytes > MAX_COMBINED_BYTES) throw new RegistrationError('registration_limit_exceeded', 'client-map row or byte limit exceeded');
  return { rows, sources: sorted };
}
