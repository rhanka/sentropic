// Bounded, authenticated Kubernetes API access for the registration collector
// (design §4.2): list ConfigMaps ONLY in the registrations namespace, with a
// label selector, bounded pagination, a 30 s overall deadline, TLS verification
// against the projected cluster CA and the projected short-lived SA token.
// An expired pagination token (410) restarts discovery from the beginning —
// discovery never continues from a newer snapshot. Every collection failure is
// `registration_source_unavailable`; it must never fall back to an empty map.
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { RegistrationError, REGISTRATION_NAMESPACE, CLIENT_MAP_LABEL, CLIENT_MAP_LABEL_VALUE } from './registration-validation.mjs';

export const COLLECT_DEADLINE_MS = 30_000;
export const PAGE_LIMIT = 100;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_PAGINATION_RESTARTS = 3;
export const REQUEST_TIMEOUT_MS = 10_000;
export const LABEL_SELECTOR = `${CLIENT_MAP_LABEL}=${CLIENT_MAP_LABEL_VALUE}`;

// One overall deadline for a whole collection: the returned AbortController
// signal is attached to EVERY request (list pages and the authority get), so a
// slow-drip response cannot outlive the deadline; the between-pages check in
// collectPages stays as a fast path.
export function createDeadline(ms = COLLECT_DEADLINE_MS) {
  const deadline = Date.now() + ms;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('collection deadline exceeded')), Math.max(0, ms));
  if (timer.unref) timer.unref();
  return { deadline, signal: controller.signal, clear: () => clearTimeout(timer) };
}

// Pure pagination core, injected with fetchPage so the selftest can drive it
// without a cluster. fetchPage(continueToken) resolves { status, body }.
export async function collectPages(fetchPage, { deadline = Date.now() + COLLECT_DEADLINE_MS, maxRestarts = MAX_PAGINATION_RESTARTS, maxBytes = MAX_RESPONSE_BYTES } = {}) {
  let continueToken; let restarts = 0; let bytes = 0;
  const items = [];
  for (;;) {
    if (Date.now() > deadline) throw new RegistrationError('registration_source_unavailable', 'collection deadline exceeded');
    const page = await fetchPage(continueToken);
    if (page.status === 410) {
      if (++restarts > maxRestarts) throw new RegistrationError('registration_source_unavailable', 'pagination restart bound exceeded');
      // Restart discovery from scratch: items and bytes collected so far belong
      // to the expired snapshot and must be discarded, never mixed with the
      // restarted listing.
      items.length = 0; bytes = 0;
      continueToken = undefined; continue;
    }
    if (page.status !== 200) throw new RegistrationError('registration_source_unavailable', `configmap list status ${page.status}`);
    bytes += page.body.length;
    if (bytes > maxBytes) throw new RegistrationError('registration_source_unavailable', 'bounded API response exceeded');
    let parsed;
    try { parsed = JSON.parse(page.body); } catch { throw new RegistrationError('registration_source_unavailable', 'malformed API response'); }
    items.push(...(parsed.items ?? []));
    continueToken = parsed.metadata?.continue || undefined;
    if (!continueToken) return items;
  }
}

const httpsGet = ({ host, port, token, ca, signal }, path, timeoutMs) => new Promise((resolve, reject) => {
  const req = https.request({ host, port, path, method: 'GET', ca, timeout: timeoutMs, signal, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }, res => {
    const chunks = []; let size = 0;
    res.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) { req.destroy(new Error('response too large')); return; }
      chunks.push(chunk);
    });
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('timeout', () => req.destroy(new Error('request timeout')));
  req.on('error', reject);
  req.end();
});

const readCredentials = (tokenPath, caPath) => {
  try { return { token: readFileSync(tokenPath, 'utf8').trim(), ca: readFileSync(caPath) }; }
  catch { throw new RegistrationError('registration_source_unavailable', 'projected API credentials unavailable'); }
};

export async function listConfigMaps({ namespace = REGISTRATION_NAMESPACE, host = process.env.KUBERNETES_SERVICE_HOST || 'kubernetes.default.svc', port = process.env.KUBERNETES_SERVICE_PORT || '443', tokenPath = process.env.REGISTRATION_TOKEN_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/token', caPath = process.env.REGISTRATION_CA_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', signal, deadline = Date.now() + COLLECT_DEADLINE_MS, request = httpsGet } = {}) {
  const { token, ca } = readCredentials(tokenPath, caPath);
  const fetchPage = async continueToken => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RegistrationError('registration_source_unavailable', 'collection deadline exceeded');
    const query = `limit=${PAGE_LIMIT}&labelSelector=${encodeURIComponent(LABEL_SELECTOR)}${continueToken ? `&continue=${encodeURIComponent(continueToken)}` : ''}`;
    try { return await request({ host, port, token, ca, signal }, `/api/v1/namespaces/${encodeURIComponent(namespace)}/configmaps?${query}`, Math.min(REQUEST_TIMEOUT_MS, remaining)); }
    catch { throw new RegistrationError('registration_source_unavailable', 'kubernetes API request failed'); }
  };
  return collectPages(fetchPage, { deadline });
}

// Reads ONE named ConfigMap (the platform-owned authority) in the registrations
// namespace. A 404 resolves null; every other failure is
// `registration_source_unavailable`.
export async function getConfigMap({ name, namespace = REGISTRATION_NAMESPACE, host = process.env.KUBERNETES_SERVICE_HOST || 'kubernetes.default.svc', port = process.env.KUBERNETES_SERVICE_PORT || '443', tokenPath = process.env.REGISTRATION_TOKEN_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/token', caPath = process.env.REGISTRATION_CA_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', signal, deadline = Date.now() + COLLECT_DEADLINE_MS, request = httpsGet } = {}) {
  const { token, ca } = readCredentials(tokenPath, caPath);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new RegistrationError('registration_source_unavailable', 'collection deadline exceeded');
  const path = `/api/v1/namespaces/${encodeURIComponent(namespace)}/configmaps/${encodeURIComponent(name)}`;
  let page;
  try { page = await request({ host, port, token, ca, signal }, path, Math.min(REQUEST_TIMEOUT_MS, remaining)); }
  catch { throw new RegistrationError('registration_source_unavailable', 'kubernetes API request failed'); }
  if (page.status === 404) return null;
  if (page.status !== 200) throw new RegistrationError('registration_source_unavailable', `configmap get status ${page.status}`);
  try { return JSON.parse(page.body); } catch { throw new RegistrationError('registration_source_unavailable', 'malformed API response'); }
}
