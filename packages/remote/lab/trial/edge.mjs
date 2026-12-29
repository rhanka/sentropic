// The public side of the trial: the edge and the one-button identity provider of the browser gate, on their two names, and the
// two networks that lead to them. The phone comes in by 127.0.0.2, the workstation and the sandbox by port 4443 of the container,
// that the workstation sees on its own loopback. Either one can be lost (see ../edge.ts for each word):
//   http://127.0.0.1:9443/?who=phone&how=end|silence|leave|deaf&ms=5000        and who=workstation
import { readFileSync } from 'node:fs';
import { createServer as createControl, get } from 'node:http';
import { connect, createServer } from 'node:net';
import { listenTierHosts } from '../../tests/browser-gate/tier-hosts.ts';

const folder = '/run-dir/gate';
const record = (t, fields = {}) => { console.log(JSON.stringify({ at: Date.now(), t, ...fields })); };
const tier = JSON.parse(readFileSync(`${folder}/tier.json`, 'utf8'));
// The identity provider of the gate takes the style and the script of its page from the site by its address. The instance answers to
// its public name alone, so that name goes with the request. Nothing else in this program uses fetch.
globalThis.fetch = (address) => new Promise((resolve, reject) => {
  get(address, { headers: { host: new URL(tier.origin).host } }, (answer) => {
    const parts = [];
    answer.on('data', (part) => parts.push(part)).on('error', reject)
      .on('end', () => resolve(new Response(Buffer.concat(parts), { status: answer.statusCode, headers: { 'content-type': answer.headers['content-type'] ?? 'text/plain' } })));
  }).on('error', reject);
});
listenTierHosts(tier, folder, record);

function network(who, address, port) {
  const [pairs, left] = [new Set(), new Set()];
  let lost;
  const join = ([near, far]) => { near.pipe(far); far.pipe(near); };
  createServer((near) => {
    const passes = !lost || lost === 'silence' || lost === 'deaf';
    record('connection', { who, passes });
    if (!passes) { near.destroy(); return; }
    const pair = [near, connect(443, '127.0.0.1')];
    pairs.add(pair);
    for (const socket of pair) {
      socket.on('error', () => {});
      socket.on('close', () => {
        if (left.has(pair) && socket === near) return; // The site cannot know.
        pairs.delete(pair);
        for (const one of pair) one.destroy();
      });
    }
    if (!lost || lost === 'deaf') join(pair);
  }).listen(port, address);
  return (how, ms) => {
    lost = how;
    const all = [...pairs];
    for (const pair of all) {
      const [near, far] = pair;
      if (how === 'end') near.destroy();
      else { if (how !== 'deaf') near.unpipe(); far.unpipe(); }
      if (how === 'leave') { pairs.delete(pair); left.add(pair); }
    }
    setTimeout(() => {
      lost = undefined;
      if (how === 'silence') for (const pair of pairs) join(pair);
      if (how === 'deaf') for (const [near] of all) near.destroy();
    }, ms);
    return all.length;
  };
}

const networks = { phone: network('phone', '127.0.0.2', 443), workstation: network('workstation', '0.0.0.0', 4443) };
createControl((request, response) => {
  const { who, how, ms } = Object.fromEntries(new URL(request.url, 'http://lab').searchParams);
  if (!networks[who] || !['end', 'silence', 'leave', 'deaf'].includes(how) || !(Number(ms) > 0)) { response.writeHead(400).end(); return; }
  record('lost', { who, how, ms, connections: networks[who](how, Number(ms)) });
  response.end();
}).listen(9443, '127.0.0.1');
