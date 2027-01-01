// Smoke of the candidate image under the rendered pod contract, one phase per
// container life: `startup`, `restart` (same credentials and database), and
// `wrong-writer` (the application DSN in place of the audit writer DSN).
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const phase = process.argv[2];
const run = process.env.REMOTE_JOB_RUN_DIR!;
const { origin } = JSON.parse(readFileSync(join(run, 'gate', 'tier.json'), 'utf8')) as { origin: string };
const app = 'http://127.0.0.1:8080';
const health = 'http://127.0.0.1:9090';
const statePath = join(run, 'smoke-state.json');

interface Control {
  readonly pg: boolean;
  readonly audit: boolean;
  readonly clockQualified: boolean;
  readonly brokerGeneration: string | null;
  readonly brokerFencePending: boolean;
  readonly latches: string[];
}

const statusOf = async (url: string) => (await fetch(url, { redirect: 'manual' })).status;
const control = async () => await (await fetch(health + '/healthz/control')).json() as Control;

async function until(label: string, limitMs: number, probe: () => Promise<boolean>): Promise<void> {
  const started = Date.now();
  while (!(await probe().catch(() => false))) {
    assert.ok(Date.now() - started < limitMs, `${label} within ${limitMs} ms`);
    await sleep(250);
  }
  console.log(`ok ${phase}: ${label} (${Date.now() - started} ms)`);
}

const database = new pg.Client({ connectionString: process.env.REMOTE_DATABASE_URL });
await database.connect();
async function rows(event: string): Promise<number> {
  const { rows: [row] } = await database.query('select count(*)::int as n from audit.events where event = $1', [event]);
  return row.n;
}

// A browser upgrade without a session is refused and recorded: one externally
// triggered append, visible as one committed row.
async function refusedUpgrade(): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const socket = request(app + '/ws/v1', {
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'c21va2Utc21va2Utc21vaw==', origin },
    });
    socket.on('response', (response) => { response.resume(); resolve(response.statusCode); });
    socket.on('upgrade', (_response, peer) => { peer.destroy(); reject(new Error('an upgrade without a session was accepted')); });
    socket.on('error', reject);
    socket.end();
  });
}
async function provesAppend(): Promise<void> {
  const before = await rows('upgrade-refused');
  assert.equal(await refusedUpgrade(), 401);
  await until('a refused upgrade is committed to audit.events', 5_000, async () => await rows('upgrade-refused') === before + 1);
}

async function provesServing(): Promise<Control> {
  // The startup probe allows 30 periods of 2 s.
  await until('/startupz is 200', 60_000, async () => await statusOf(health + '/startupz') === 200);
  assert.equal(await statusOf(health + '/readyz'), 200);
  assert.equal(await statusOf(health + '/livez'), 200);
  await until('the predecessor barrier completes', 30_000, async () => !(await control()).brokerFencePending);
  const state = await control();
  assert.deepEqual([state.pg, state.audit, state.clockQualified, state.latches], [true, true, true, []]);
  return state;
}

if (phase === 'startup') {
  const paths = readFileSync(join(run, 'image-paths'), 'utf8').split('\n').map(path => path.replace(/^\.?\//u, ''));
  assert.ok(paths.includes('app/dist/ui/assets/app.js'), 'the inspected filesystem contains the built page');
  assert.deepEqual(paths.filter(path => /(?:^|\/)(?:candidates\/page|@sentropic\/chat-ui|sentropic-chat-ui-[^/]+\.tgz)(?:\/|$)/u.test(path)),
    [], 'the page candidate and its package must stay out of the runtime');
  const state = await provesServing();
  const index = await fetch(app + '/', { redirect: 'manual' });
  assert.equal(index.status, 302);
  assert.equal(index.headers.get('location'), '/auth/login');
  assert.equal(await index.text(), '');
  assert.equal(index.headers.get('content-security-policy'),
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' wss://${new URL(origin).host}; frame-ancestors 'none'; manifest-src 'self'`);
  const json = await fetch(app + '/', { headers: { accept: 'application/json' }, redirect: 'manual' });
  assert.equal(json.status, 401);
  assert.equal(json.headers.has('location'), false);
  const font = await fetch(app + '/assets/inter.woff2');
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(Buffer.from(await font.arrayBuffer()).toString('ascii', 0, 4), 'wOF2');
  const license = await fetch(app + '/assets/inter-license.txt');
  assert.match(await license.text(), /SIL Open Font License/);
  // The browser gate loads the signed-in document. Probe every referenced asset here.
  const html = readFileSync('src/ui/shell/index.html', 'utf8');
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gu)].map((match) => match[1]);
  assert.ok(assets.some((path) => path.endsWith('.js')) && assets.some((path) => path.endsWith('.css')), html);
  for (const path of [...assets, '/assets/login.js', '/assets/login.css', '/auth/step-up/blank', '/auth/step-up/done']) {
    const response = await fetch(app + path);
    assert.equal(response.status, 200, path);
    const bytes = await response.arrayBuffer();
    assert.ok(bytes.byteLength > 0, path);
    if (path.startsWith('/auth/step-up/')) {
      const popup = new TextDecoder().decode(bytes);
      assert.match(popup, /<link rel="stylesheet" href="\/assets\/entropic\.css\?v=[a-f0-9]{16}">/u);
      assert.doesNotMatch(popup, /\{\{|<style| style=/u);
    }
  }
  assert.equal(await statusOf(app + '/healthz/control'), 404, 'the control plane is not public');
  console.log(`ok ${phase}: the shell redirects and its ${assets.length} assets are served`);
  await provesAppend();
  writeFileSync(statePath, JSON.stringify({ generation: state.brokerGeneration, refused: await rows('upgrade-refused') }));
} else if (phase === 'restart') {
  const before = JSON.parse(readFileSync(statePath, 'utf8')) as { generation: string; refused: number };
  // The latches stay empty: the first life wrote its clean-stop marker.
  const state = await provesServing();
  assert.equal(BigInt(state.brokerGeneration!), BigInt(before.generation) + 1n, 'the restart claims the next generation');
  assert.equal(await rows('upgrade-refused'), before.refused, 'the rows of the previous life are durable');
  console.log(`ok ${phase}: generation ${before.generation} to ${state.brokerGeneration}, ${before.refused} earlier row(s) kept`);
  await provesAppend();
} else if (phase === 'wrong-writer') {
  await until('/readyz is 200', 60_000, async () => await statusOf(health + '/readyz') === 200);
  for (let probe = 0; probe < 5; probe += 1) {
    assert.equal(await statusOf(health + '/startupz'), 200, 'emergency service survives a writer outage');
    assert.equal((await control()).audit, false);
    await sleep(1_000);
  }
  // The emergency plane answers during a writer outage.
  assert.equal(await statusOf(health + '/readyz'), 200);
  assert.equal((await fetch(app + '/api/v1/kill', { method: 'POST', headers: { origin } })).status, 401);
  console.log(`ok ${phase}: /startupz 200 with audit false, /readyz 200 and the kill route reachable`);
} else {
  throw new Error('usage: image-smoke.ts startup|restart|wrong-writer');
}
await database.end();
