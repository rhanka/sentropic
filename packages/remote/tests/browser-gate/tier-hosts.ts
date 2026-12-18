// The two public hosts of the tier behind one TLS listener: the edge in front of
// the candidate, and the identity provider on its own origin.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import { join } from 'node:path';
import { createEdge } from './edge.ts';
import { createIssuer } from './issuer.ts';
import type { RecordEvent, Tier } from './tier.ts';

export function listenTierHosts(tier: Tier, directory: string, record: RecordEvent): Server {
  const read = (name: string) => readFileSync(join(directory, name), 'utf8');
  const hosts = { remote: new URL(tier.origin).host, issuer: new URL(tier.issuer).host };
  if (hosts.remote === hosts.issuer) throw new Error('the identity provider must not share the Remote origin');
  const edge = createEdge();
  const issuer = createIssuer(tier, record);
  const tls = createServer({ key: read('tls.key'), cert: read('tls.crt') }, (request, response) => {
    if (request.headers.host === hosts.remote) return edge.handle(request, response);
    if (request.headers.host === hosts.issuer) {
      void issuer(request, response).catch((error: unknown) => { record('issuer-error', { message: String(error) }); response.destroy(); });
      return;
    }
    response.writeHead(421).end();
  });
  tls.on('upgrade', (request, socket, head) => {
    if (request.headers.host === hosts.remote) edge.upgrade(request, socket, head);
    else socket.destroy();
  });
  return tls.listen(443, '127.0.0.1');
}
