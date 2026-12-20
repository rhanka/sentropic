import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function opaque() {
  return randomBytes(32).toString('base64url');
}

export function cookie(name: string, value: string, maxAge?: number, partitioned = false) {
  return `${name}=${value}; Secure; HttpOnly; Path=/; SameSite=${partitioned ? 'None; Partitioned' : 'Lax'}` +
    (maxAge === undefined ? '' : `; Max-Age=${maxAge}`);
}

export function cookies(req: IncomingMessage) {
  const values = new Map<string, string>();
  for (const pair of (req.headers.cookie ?? '').split(/;\s*/)) {
    const equals = pair.indexOf('=');
    if (equals < 0) continue;
    const name = pair.slice(0, equals);
    if (values.has(name)) return;
    values.set(name, pair.slice(equals + 1));
  }
  return values;
}

export function send(res: ServerResponse, status: number, value?: unknown) {
  if (value === undefined) return res.writeHead(status).end();
  return res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
}

export function redirect(res: ServerResponse, location: string, setCookies: string[] = []) {
  return res.writeHead(302, {
    Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': setCookies,
  }).end();
}

export function sameOrigin(req: IncomingMessage, origin: string) {
  return req.headers.origin === origin && req.headers['sec-fetch-site'] === 'same-origin';
}

export async function body(req: IncomingMessage, maxBytes = 65_536) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body exceeds fixture limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function jsonBody<T>(req: IncomingMessage): Promise<T> {
  return JSON.parse((await body(req)).toString());
}
