// T8 ceilings (slow store double) and T9 logs (captured by run.sh after
// every phase, including the bad-certificate one).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const PHASE = process.env.PHASE || 'limits';
const only = (want) => (PHASE === want ? {} : { skip: `phase=${PHASE}` });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });
const UNAVAILABLE = ['cache-control', 'connection', 'content-length', 'content-security-policy', 'content-type', 'cross-origin-resource-policy', 'date', 'permissions-policy', 'referrer-policy', 'retry-after', 'server', 'x-content-type-options'];

// Fire n slow downloads; resolves when a 503 is seen, all n answered, or
// timeout. Held requests are destroyed by the caller via the returned reqs.
function flood(n, accountOf) {
  return new Promise((resolve) => {
    const reqs = [];
    const results = [];
    let done = false;
    const finish = () => { if (!done) { done = true; resolve({ reqs, results }); } };
    const timer = setTimeout(finish, 25000);
    let answered = 0;
    for (let i = 0; i < n; i++) {
      const req = http.request({
        host: 'nginx', port: 8082, agent,
        path: `/file/benchbucket/double/slow?account=${accountOf(i)}`,
      }, (res) => {
        results.push({ status: res.statusCode, headers: res.headers });
        res.destroy();
        if (res.statusCode === 503) { clearTimeout(timer); finish(); }
        if (++answered >= n) { clearTimeout(timer); finish(); }
      });
      req.on('error', () => {
        if (++answered >= n) { clearTimeout(timer); finish(); }
      });
      req.end();
      reqs.push(req);
    }
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('T8 per-account ceiling: the 257th slow download gets the fixed 503', only('limits'), async () => {
  const account = sha('bench-account-a');
  const { reqs, results } = await flood(260, () => account);
  reqs.forEach((r) => r.destroy());
  const denied = results.filter((r) => r.status === 503);
  assert.ok(denied.length >= 1, `expected a ceiling 503, got statuses ${[...new Set(results.map((r) => r.status))]}`);
  assert.equal(denied[0].headers['retry-after'], '5');
  assert.deepEqual(Object.keys(denied[0].headers).sort(), UNAVAILABLE);
  await sleep(1500);
});

test('T8 total ceiling: the 501st slow download gets the fixed 503', only('limits'), async () => {
  const { reqs, results } = await flood(510, (i) => sha(`bench-account-${i}`));
  reqs.forEach((r) => r.destroy());
  const denied = results.filter((r) => r.status === 503);
  assert.ok(denied.length >= 1, `expected a ceiling 503, got ${results.length} answers`);
  assert.equal(denied[0].headers['retry-after'], '5');
  await sleep(1500);
});

test('T9 logs: no address, key or signature in nginx access or error logs', only('logs'), () => {
  const log = fs.readFileSync('/state/nginx.log', 'utf8');
  const signed = fs.readFileSync('/state/signed.log', 'utf8');
  assert.ok(log.length > 1000, 'log capture is not empty');
  assert.match(log, /GET 503 /, 'failures are followable in the access log');
  const signatures = [...new Set([...signed.matchAll(/X-Amz-Signature=([0-9a-f]{64})/g)].map((m) => m[1]))];
  assert.ok(signatures.length > 0, 'bench produced signed URLs to check against');
  for (const s of ['benchbucket', 'file.txt', 'page.html', 'X-Amz-Signature', 'Signature=', 'LEAKSENTINEL', 'deadbeef', ...signatures]) {
    assert.ok(!log.includes(s), `nginx log leaked ${s.slice(0, 24)}`);
  }
});
