// The counterparties of the candidate in the browser gate: the tier edge and
// the identity provider on their two real hosts behind one TLS listener, the
// pinned workstation, and a loopback control API for the driver. Remote itself
// is the candidate image started by `scripts/candidate-gate.sh`; nothing of the
// product is composed here.
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createControl } from 'node:http';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { listenTierHosts } from './tier-hosts.ts';
import type { Tier } from './tier.ts';
import { dialWorkstation } from './workstation.ts';

const directory = join(process.env.REMOTE_JOB_RUN_DIR!, 'gate');
const read = (name: string) => readFileSync(join(directory, name), 'utf8');
const tier = JSON.parse(read('tier.json')) as Tier;
const hosts = { remote: new URL(tier.origin).host, issuer: new URL(tier.issuer).host };

const events: Record<string, unknown>[] = [];
const record = (t: string, fields: Record<string, unknown> = {}) => {
  events.push({ at: Date.now(), t, ...fields });
  console.log(JSON.stringify(events.at(-1)));
};
let refusesAcquire = false;
let publish: (() => void) | undefined;
// The read model takes rows in ascending session id order only.
const sessions = [
  { sid: 'gate-grant-shell', name: 'Gate shell', workspaceId: 'ws-gate-grant' },
  { sid: 'gate-shell', name: 'Gate shell', workspaceId: 'ws-gate' },
];
/** With it, the workstation shares only the sessions of this workspace. */
let workspace: string | undefined;

listenTierHosts(tier, directory, record);

createControl((request, response) => {
  void (async () => {
    if (request.method === 'POST') {
      const order = (await json(request)) as { refuse?: boolean; workspace?: string };
      refusesAcquire = order.refuse === true;
      if (order.workspace !== workspace) {
        workspace = order.workspace;
        publish?.();
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ workstationLive: Boolean(publish), tier: hosts, events }));
  })();
}).listen(7443, '127.0.0.1');

// The broker refuses the trunk until its predecessor barrier completed, so the
// workstation retries as the real agent does.
while (!publish) {
  publish = await dialWorkstation({
    tier, record, ca: read('ca.crt'), privateKey: createPrivateKey(read('workstation.pem')),
    sessions: () => sessions.filter(({ workspaceId }) => workspaceId === (workspace ?? workspaceId)),
    conversations: true, refusesAcquire: () => refusesAcquire,
  }).catch(() => undefined);
  if (!publish) await sleep(1_000);
}
record('workstation-live');
