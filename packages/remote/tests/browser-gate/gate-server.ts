// The counterparties of the candidate in the browser gate: the tier edge and
// the identity provider on their two real hosts behind one TLS listener, the
// pinned workstation, and a loopback control API for the driver. Remote itself
// is the candidate image started by `scripts/candidate-gate.sh`; nothing of the
// product is composed here.
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createControl } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { createEdge } from './edge.ts';
import { createIssuer } from './issuer.ts';
import type { Tier } from './tier.ts';
import { dialWorkstation } from './workstation.ts';

const directory = join(process.env.REMOTE_JOB_RUN_DIR!, 'gate');
const read = (name: string) => readFileSync(join(directory, name), 'utf8');
const tier = JSON.parse(read('tier.json')) as Tier;
const hosts = { remote: new URL(tier.origin).host, issuer: new URL(tier.issuer).host };
if (hosts.remote === hosts.issuer) throw new Error('the identity provider must not share the Remote origin');

const events: Record<string, unknown>[] = [];
const record = (t: string, fields: Record<string, unknown> = {}) => {
  events.push({ at: Date.now(), t, ...fields });
  console.log(JSON.stringify(events.at(-1)));
};
let refusesAcquire = false;
let workstationLive = false;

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
tls.listen(443, '127.0.0.1');

createControl((request, response) => {
  void (async () => {
    if (request.method === 'POST') refusesAcquire = ((await json(request)) as { refuse?: boolean }).refuse === true;
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ workstationLive, tier: hosts, events }));
  })();
}).listen(7443, '127.0.0.1');

// The broker refuses the trunk until its predecessor barrier completed, so the
// workstation retries as the real agent does.
while (!workstationLive) {
  workstationLive = await dialWorkstation({
    tier, record, ca: read('ca.crt'), privateKey: createPrivateKey(read('workstation.pem')),
    // The read model takes rows in ascending session id order only.
    sessions: [{ sid: 'gate-grant-shell', name: 'Gate grant shell' }, { sid: 'gate-shell', name: 'Gate shell' }],
    refusesAcquire: () => refusesAcquire,
  }).then(() => true, () => false);
  if (!workstationLive) await sleep(1_000);
}
record('workstation-live');
