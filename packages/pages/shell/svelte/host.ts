import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const build = new URL('../../dist/', import.meta.url);
export const pageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const shellFiles = new Map([
  ['/shell.js', 'text/javascript; charset=utf-8'],
  ['/favicon.ico', 'image/x-icon'],
  ['/shell.css', 'text/css; charset=utf-8'],
  ['/inter-latin-wght-normal.woff2', 'font/woff2'],
  ['/Inter-LICENSE.txt', 'text/plain; charset=utf-8'],
  ['/SENT-logo-squared.svg', 'image/svg+xml'],
  ['/manifest.webmanifest', 'application/manifest+json'],
  ['/icon-192.png', 'image/png'],
  ['/icon-512.png', 'image/png'],
  ['/icon-512-maskable.png', 'image/png'],
  ['/apple-touch-icon.png', 'image/png'],
]);
const installFiles = new Set(['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/icon-512-maskable.png', '/apple-touch-icon.png']);

export function createShell(siteOrigin: string, rawBase: string, mode: 'pg0' | 'v0' = 'pg0', assets?: string) {
  const site = new URL(siteOrigin);
  const rawHost = mode === 'v0' ? site.host : `${rawBase}${site.port ? ':' + site.port : ''}`;
  const rawOrigin = (id: string) => `https://${id}.${rawHost}`;
  const csp = (id?: string) => `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-src ${id ? rawOrigin(id) : "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; manifest-src 'self'`;

  function artifactId(host = '', base = site.host): string | undefined {
    const suffix = '.' + base;
    const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : '';
    return pageIdPattern.test(label) ? label : undefined;
  }

  async function render(path: string, id?: string, headerKey?: string): Promise<Response | undefined> {
    const page = id && pageIdPattern.test(id) ? id : undefined;
    const storageKey = page && headerKey && /^[0-9a-f]{16}\.[0-9a-f-]{36}$/.test(headerKey)
      ? ` data-header-key="${headerKey}"` : '';
    if (path === '/' || (mode === 'v0' && page && path === `/p/${page}`)) {
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp(page),
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      };
      return new Response(`<!doctype html>
<html lang="${mode === 'v0' ? 'fr' : 'en'}" data-st-theme="entropic">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sentropic Pages</title>
<link rel="icon" href="/favicon.ico">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#080c10">
${page ? '' : `<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="apple-mobile-web-app-title" content="Pages">`}
<link rel="stylesheet" href="/shell.css">
<body data-mode="${page ? 'artifact' : 'site'}"${mode === 'v0' && page ? ` data-artifact-id="${page}"` : ''}${storageKey}>
<script type="module" src="/shell.js"></script>
</body>
</html>`, { headers });
    }
    const type = shellFiles.get(path);
    if (!type || (page && installFiles.has(path))) return;
    const bytes = await readFile(join(assets ?? fileURLToPath(build), path));
    return new Response(bytes, { headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (mode !== 'pg0' || req.method !== 'GET') return false;
    const id = artifactId(req.headers.host);
    if (!id && req.headers.host !== site.host) return false;
    const path = req.url?.split('?', 1)[0] ?? '';
    const response = await render(path, id);
    if (!response) return false;
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    return true;
  }

  return { handle, artifactId, rawOrigin, render, csp };
}
