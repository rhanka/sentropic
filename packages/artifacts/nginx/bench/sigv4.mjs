// Minimal SigV4 for the bench: presigned GET (app) and signed PUT (seeding).
// No dependency: node:crypto only. Region us-east-1 matches MinIO defaults.
import { createHash, createHmac } from 'node:crypto';

const REGION = 'us-east-1';
const SERVICE = 's3';
export const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function amzDates(date) {
  const d = date ?? new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
  return { stamp, amz: `${stamp}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z` };
}

function signingKey(secret, stamp) {
  let k = hmac('AWS4' + secret, stamp);
  k = hmac(k, REGION); k = hmac(k, SERVICE); return hmac(k, 'aws4_request');
}

function canonicalQuery(params) {
  return Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
}

// headers: lowercase name -> value, must include host. Returns {sortedNames, canonicalHeaders}.
function canonicalHeaders(headers) {
  const names = Object.keys(headers).sort();
  const text = names.map((n) => `${n}:${String(headers[n]).trim()}`).join('\n') + '\n';
  return { names: names.join(';'), text };
}

function toSign({ method, path, query, headers, payloadHash, stamp, amz }) {
  const { names, text } = canonicalHeaders(headers);
  const canonical = [method, encPath(path), query, text, names, payloadHash].join('\n');
  const scope = `${stamp}/${REGION}/${SERVICE}/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', amz, scope, sha256hex(canonical)].join('\n');
  return { scope, sts };
}

function encPath(path) {
  return path.split('/').map(enc).join('/');
}

// Presigned GET URL path+query (never a host), valid `expires` seconds.
// `extraHeaders` (e.g. {range}) are signed, so the signature binds them.
export function presignGet({ host, path, accessKey, secret, expires = 60, extraHeaders = {}, date }) {
  const { stamp, amz } = amzDates(date);
  const headers = { host, ...extraHeaders };
  const { names } = canonicalHeaders(headers);
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${stamp}/${REGION}/${SERVICE}/aws4_request`,
    'X-Amz-Date': amz,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': names,
  };
  const { sts } = toSign({ method: 'GET', path, query: canonicalQuery(query), headers, payloadHash: 'UNSIGNED-PAYLOAD', stamp, amz });
  const signature = createHmac('sha256', signingKey(secret, stamp)).update(sts, 'utf8').digest('hex');
  return `${encPath(path)}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}

// Authorization header for a direct request (bench seeding PUTs).
export function signedHeaders({ method, host, path, accessKey, secret, body = '', headers = {}, date }) {
  const { stamp, amz } = amzDates(date);
  const all = { host, 'x-amz-content-sha256': sha256hex(body), 'x-amz-date': amz, ...headers };
  const { names } = canonicalHeaders(all);
  const { scope, sts } = toSign({ method, path, query: '', headers: all, payloadHash: all['x-amz-content-sha256'], stamp, amz });
  const signature = createHmac('sha256', signingKey(secret, stamp)).update(sts, 'utf8').digest('hex');
  return { Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names}, Signature=${signature}`, 'x-amz-content-sha256': all['x-amz-content-sha256'], 'x-amz-date': amz };
}
