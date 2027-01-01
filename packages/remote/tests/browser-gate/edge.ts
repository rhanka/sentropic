// The tier edge: exactly the rules of the platform request, read from it, in
// front of the candidate's port 8080. Any other path is an edge 404, so a path
// the shell needs and the request omits fails the gate.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { request as forward } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

const requestFile = new URL('../../deploy/requests/sentropic-remote.md', import.meta.url);
const upstream = { host: '127.0.0.1', port: 8080 };

export function readEdgeRules(): { readonly kind: string; readonly path: string }[] {
  const text = readFileSync(requestFile, 'utf8');
  const rules = [...text.matchAll(/``(Path|PathPrefix)\(`([^`]+)`\)``/gu)].map(([, kind, path]) => ({ kind, path }));
  assert.equal(rules.length, 13, 'the platform request lists thirteen edge rules');
  return rules;
}

export function createEdge() {
  const rules = readEdgeRules();
  const streams = new Set(['/trunk/v1', '/ws/v1']);
  const routed = (path: string) => rules.some(({ kind, path: rule }) => kind === 'Path' ? path === rule : path.startsWith(rule));

  function open(incoming: IncomingMessage) {
    const path = (incoming.url ?? '/').split('?', 1)[0];
    if (!routed(path)) return undefined;
    const headers = { ...incoming.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': incoming.socket.remoteAddress ?? '' };
    // `remote-trunk-no-compression`, on the two stream mounts only.
    if (streams.has(path)) delete headers['sec-websocket-extensions'];
    return forward({ ...upstream, method: incoming.method, path: incoming.url, headers });
  }

  return {
    handle(incoming: IncomingMessage, outgoing: ServerResponse): void {
      const proxied = open(incoming);
      if (!proxied) {
        outgoing.writeHead(404, { 'x-gate-edge': 'unrouted' }).end();
        return;
      }
      proxied.on('response', (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      proxied.on('error', () => { if (outgoing.headersSent) outgoing.destroy(); else outgoing.writeHead(502).end(); });
      incoming.pipe(proxied);
    },
    upgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer): void {
      const proxied = open(incoming);
      socket.on('error', () => { proxied?.destroy(); });
      if (!proxied) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const statusLine = (response: IncomingMessage) => `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n` +
        response.rawHeaders.reduce((lines, value, index) => lines + value + (index % 2 ? '\r\n' : ': '), '') + '\r\n';
      proxied.on('upgrade', (response, peer, first) => {
        socket.write(statusLine(response));
        if (first.length > 0) socket.write(first);
        if (head.length > 0) peer.write(head);
        peer.on('error', () => { socket.destroy(); });
        peer.on('close', () => { socket.destroy(); });
        socket.on('close', () => { peer.destroy(); });
        peer.pipe(socket).pipe(peer);
      });
      proxied.on('response', (response) => { socket.write(statusLine(response)); response.pipe(socket); });
      proxied.on('error', () => { socket.destroy(); });
      proxied.end();
    },
  };
}
