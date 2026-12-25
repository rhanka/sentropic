// Only HTTP requests cross the pipe. Each child loads the same private key locally.
import { once } from 'node:events';
import { join } from 'node:path';
const [dist, directory, version, binding] = process.argv.slice(2);
const { loadNodeKey } = await import(join(dist, 'workstation/enrolment-client/node-key.js'));
const { renewPairing } = await import(join(dist, 'workstation/enrolment-client/renewal.js'));
const node = loadNodeKey({ configDir: directory });
if (node.state !== 'present') throw new Error('missing sandbox key');
process.send('ready');
await once(process, 'message');
const result = await renewPairing({
  directory, binding: JSON.parse(binding), privateKeyPem: node.privateKeyPem, clientVersion: version,
  now: Date.now, enabled: () => true, random: () => 0.5, signal: new AbortController().signal,
  async fetchImpl(url, init) {
    process.send({ url, body: init.body });
    const [{ status, body }] = await once(process, 'message');
    return new Response(body, { status });
  },
});
process.send(result.kind);
process.disconnect();
