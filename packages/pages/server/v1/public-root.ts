import type { IncomingMessage } from 'node:http';
import { plainScreen, type PlainScreen } from './plain-screens.ts';

function publicPage(req: IncomingMessage, screen: PlainScreen, status: number, contact?: string) {
  const response = plainScreen(req.headers['accept-language'], screen, { contact }, status);
  const csp = response.headers.get('content-security-policy');
  if (csp) response.headers.set('Content-Security-Policy', csp.replace("form-action 'self'", "form-action 'none'"));
  response.headers.set('Referrer-Policy', 'no-referrer');
  return req.method === 'HEAD' ? new Response(null, response) : response;
}

export function publicNotFound(req: IncomingMessage) {
  return publicPage(req, 'visitor_closed', 404);
}

export function publicRoot(req: IncomingMessage, path: string, contact: string) {
  if (path !== '/' || (req.method !== 'GET' && req.method !== 'HEAD')) return publicNotFound(req);
  return publicPage(req, 'public_root', 200, contact);
}
