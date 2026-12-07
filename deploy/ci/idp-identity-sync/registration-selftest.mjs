// Synthetic selftest for the registration contract v1 (client-map cut) and
// the collector, with mocked Kubernetes discovery — no cluster, no real
// identifiers (design §8.1 restricted to the client map).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { RegistrationError, REGISTRATION_NAMESPACE, CLIENT_MAP_HEADER, AUTHORITY_HEADER, MAX_REGISTRATIONS, MAX_CLIENT_MAP_ROWS, validateRegistration, parseClientMapCsv, parseAuthorityCsv } from '../../k8s/overlays/preprod/idp-identity-sync/registration-validation.mjs';
import { collectRegistrations } from '../../k8s/overlays/preprod/idp-identity-sync/registration-collector.mjs';
import { collectPages, listConfigMaps, COLLECT_DEADLINE_MS } from '../../k8s/overlays/preprod/idp-identity-sync/registration-kube.mjs';

const VERIFY = new URL('../../k8s/overlays/preprod/idp-identity-sync/registration-verify.sh', import.meta.url).pathname;
const verify = dir => spawnSync('sh', [VERIFY], { env: { ...process.env, REGISTRATION_DIR: dir }, encoding: 'utf8' });

const HEADER = CLIENT_MAP_HEADER;
const cm = (name, data = `${HEADER}\nfixture-alpha,fixture-alpha-preprod\n`, patch = {}) => ({
  metadata: { name, namespace: REGISTRATION_NAMESPACE, resourceVersion: '11', labels: { 'sentropic.io/idp-client-map': 'true' }, annotations: { 'sentropic.io/registration-owner': name.slice('idp-registration-'.length), 'sentropic.io/registration-version': '1' }, ...patch },
  data: { 'client-map.csv': data },
});
// Platform-owned authority ConfigMap: one owner_id,prod_client_id,preprod_client_id
// triple per authorized row (synthetic ids only).
const authorityCm = rows => ({ metadata: { name: 'registration-authority', namespace: REGISTRATION_NAMESPACE, resourceVersion: '7' }, data: { 'client-map-authority.csv': `${AUTHORITY_HEADER}\n${rows.join('\n')}${rows.length ? '\n' : ''}` } });
const authorityRaw = text => ({ metadata: { name: 'registration-authority', namespace: REGISTRATION_NAMESPACE, resourceVersion: '7' }, data: { 'client-map-authority.csv': text } });
// Derives the authority that would legitimize exactly the given items.
const authorityFor = items => authorityCm([...new Set(items.flatMap(it => {
  const owner = it.metadata.annotations['sentropic.io/registration-owner'];
  return it.data['client-map.csv'].split('\n').slice(1).filter(Boolean).map(line => `${owner},${line}`);
}))]);
const collect = (items, dir, authority = authorityFor(items)) =>
  collectRegistrations({ dir, list: async () => items, get: async () => authority });
const codeOf = error => { assert.ok(error instanceof RegistrationError, `expected RegistrationError, got ${error}`); return error.code; };
const vcode = c => { try { validateRegistration(c); return 'ok'; } catch (e) { return codeOf(e); } };
const pcode = text => { try { parseClientMapCsv(text); return 'ok'; } catch (e) { return codeOf(e); } };
const acode = text => { try { parseAuthorityCsv(text); return 'ok'; } catch (e) { return codeOf(e); } };
const collectCode = async (items, authority) => {
  try { await collect(items, mkdtempSync(join(tmpdir(), 'reg-')), authority); }
  catch (e) { return codeOf(e); }
  throw new Error('expected collection to fail');
};

export async function registrationTests() {
  let passed = 0;
  const check = async (name, fn) => { await fn(); passed++; console.log(`PASS: ${name}`); };
  const tmp = () => mkdtempSync(join(tmpdir(), 'reg-'));

  await check('two valid registrations merge deterministically regardless of API order', async () => {
    const a = cm('idp-registration-fixture-owner-a', `${HEADER}\nfixture-alpha,fixture-alpha-preprod\n`);
    const b = cm('idp-registration-fixture-owner-b', `${HEADER}\nfixture-beta,fixture-beta-preprod\n`);
    const d1 = tmp(); const d2 = tmp();
    try {
      const r1 = await collect([a, b], d1);
      const r2 = await collect([b, a], d2);
      assert.deepEqual(r1, { sources: 2, rows: 2 });
      assert.deepEqual(r2, r1);
      const csv = `${HEADER}\nfixture-alpha,fixture-alpha-preprod\nfixture-beta,fixture-beta-preprod\n`;
      assert.equal(readFileSync(join(d1, 'client-map.csv'), 'utf8'), csv);
      assert.equal(readFileSync(join(d2, 'client-map.csv'), 'utf8'), csv);
      assert.match(readFileSync(join(d1, 'SHA256SUMS'), 'utf8'), /^[a-f0-9]{64}  client-map\.csv\n[a-f0-9]{64}  source-snapshot\.json\n$/m);
      const snap = JSON.parse(readFileSync(join(d1, 'source-snapshot.json'), 'utf8'));
      assert.equal(snap.registration_sources, 2); assert.equal(snap.client_map_rows, 2);
      assert.deepEqual(snap.sources.map(s => s.name), ['idp-registration-fixture-owner-a', 'idp-registration-fixture-owner-b']);
    } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
  });

  await check('header-only source and zero sources are valid empty states', async () => {
    const d = tmp();
    try {
      assert.deepEqual(await collect([cm('idp-registration-fixture-owner-a', `${HEADER}\n`)], d, authorityFor([cm('idp-registration-fixture-owner-a')])), { sources: 1, rows: 0 });
      assert.equal(readFileSync(join(d, 'client-map.csv'), 'utf8'), `${HEADER}\n`);
      assert.deepEqual(await collect([], d), { sources: 0, rows: 0 });
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  await check('metadata violations are registration_source_invalid', async () => {
    assert.equal(vcode(cm('idp-registration-fixture-owner-a', undefined, { annotations: { 'sentropic.io/registration-owner': 'other-owner', 'sentropic.io/registration-version': '1' } })), 'registration_source_invalid');
    assert.equal(vcode(cm('idp-registration-fixture-owner-a', undefined, { labels: {} })), 'registration_source_invalid');
    assert.equal(vcode(cm('idp-registration-fixture-owner-a', undefined, { annotations: { 'sentropic.io/registration-owner': 'fixture-owner-a', 'sentropic.io/registration-version': '2' } })), 'registration_source_invalid');
    assert.equal(vcode(cm('other-name')), 'registration_source_invalid');
    const wrongNs = cm('idp-registration-fixture-owner-a'); wrongNs.metadata.namespace = 'other-namespace';
    assert.equal(vcode(wrongNs), 'registration_source_invalid');
    assert.equal(vcode({ metadata: cm('idp-registration-fixture-owner-a').metadata, data: {} }), 'registration_source_invalid');
    assert.equal(vcode(cm('idp-registration-fixture-owner-a', '')), 'client_map_invalid');
    assert.equal(vcode(cm('idp-registration-fixture-owner-a')), 'ok');
  });

  await check('invalid client-map payloads are client_map_invalid', async () => {
    const row = 'fixture-alpha,fixture-alpha-preprod';
    const bad = [`wrong,header\n${row}\n`, `${HEADER}\n,fixture-alpha-preprod\n`, `${HEADER}\nfixture-alpha,\n`,
      `${HEADER}\nfixture-alpha,fixture-alpha-preprod,extra\n`, `${HEADER}\n\n${row}\n`,
      "\uFEFF" + `${HEADER}\n${row}\n`,
      `${HEADER}\nbad/id,fixture-alpha-preprod\n`, `${HEADER}\n fixture-alpha,fixture-alpha-preprod\n`];
    for (const text of bad) assert.equal(pcode(text), 'client_map_invalid', JSON.stringify(text));
    assert.equal(pcode(''), 'client_map_invalid');
    assert.equal(pcode(`${HEADER}\n`), 'ok');
    assert.equal(pcode(HEADER), 'ok');
    assert.equal(pcode(`${HEADER}\r\n${row}\r\n`), 'ok');
    assert.deepEqual(parseClientMapCsv(`${HEADER}\r\n${row}\r\n`), [{ prod: 'fixture-alpha', preprod: 'fixture-alpha-preprod' }]);
  });

  await check('duplicate prod ids or preprod targets across all sources are client_map_duplicate', async () => {
    const row = 'fixture-alpha,fixture-alpha-preprod';
    assert.equal(await collectCode([cm('idp-registration-fixture-owner-a', `${HEADER}\n${row}\n`), cm('idp-registration-fixture-owner-b', `${HEADER}\n${row}\n`)]), 'client_map_duplicate');
    assert.equal(await collectCode([cm('idp-registration-fixture-owner-a', `${HEADER}\n${row}\n`), cm('idp-registration-fixture-owner-b', `${HEADER}\nother-prod,fixture-alpha-preprod\n`)]), 'client_map_duplicate');
    assert.equal(await collectCode([cm('idp-registration-fixture-owner-a', `${HEADER}\n${row}\n${row}\n`)]), 'client_map_duplicate');
  });

  await check('the platform authority gate is fail-closed with registration_unauthorized', async () => {
    const a = cm('idp-registration-fixture-owner-a');
    const b = cm('idp-registration-fixture-owner-b', `${HEADER}\nfixture-beta,fixture-beta-preprod\n`);
    // Authorized rows pass.
    assert.deepEqual(await collect([a, b], tmp(), authorityFor([a, b])), { sources: 2, rows: 2 });
    // Claiming another owner's prod client id.
    const claimProd = cm('idp-registration-fixture-owner-a', `${HEADER}\nfixture-beta,fixture-alpha-preprod\n`);
    assert.equal(await collectCode([claimProd, b], authorityFor([a, b])), 'registration_unauthorized');
    // Claiming another owner's preprod target.
    const claimTarget = cm('idp-registration-fixture-owner-a', `${HEADER}\nfixture-alpha,fixture-beta-preprod\n`);
    assert.equal(await collectCode([claimTarget, b], authorityFor([a, b])), 'registration_unauthorized');
    // Unknown owner (not listed in the authority at all).
    assert.equal(await collectCode([a], authorityFor([b])), 'registration_unauthorized');
    // Missing authority ConfigMap.
    assert.equal(await collectCode([a], null), 'registration_unauthorized');
    // Authority present but the key is missing / the payload is invalid.
    assert.equal(await collectCode([a], { metadata: { name: 'registration-authority', namespace: REGISTRATION_NAMESPACE }, data: {} }), 'registration_unauthorized');
    assert.equal(await collectCode([a], authorityRaw('owner_id,prod,preprod\n')), 'registration_unauthorized');
    assert.equal(await collectCode([a], authorityRaw('')), 'registration_unauthorized');
    assert.equal(acode(`${AUTHORITY_HEADER}\nfixture-owner-a,fixture-alpha,fixture-alpha-preprod\nfixture-owner-a,fixture-alpha,fixture-alpha-preprod\n`), 'registration_unauthorized', 'duplicate authority rows are invalid');
    assert.equal(acode(`\uFEFF${AUTHORITY_HEADER}\n`), 'registration_unauthorized');
    assert.equal(acode(`${AUTHORITY_HEADER}\n`), 'ok', 'a header-only authority is structurally valid');
    assert.equal(acode(`${AUTHORITY_HEADER}\nfixture-owner-a,fixture-alpha,fixture-alpha-preprod\n`), 'ok');
    // Authority present + zero registrations is a valid empty map.
    const d = tmp();
    try {
      assert.deepEqual(await collect([], d, authorityFor([a])), { sources: 0, rows: 0 });
      assert.equal(readFileSync(join(d, 'client-map.csv'), 'utf8'), `${HEADER}\n`);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  await check('collection failure is registration_source_unavailable and never an empty map', async () => {
    const d = join(tmp(), 'snapshot');
    try { await collectRegistrations({ dir: d, list: async () => { throw new Error('api down'); }, get: async () => authorityCm([]) }); assert.fail('must fail'); }
    catch (e) { assert.equal(codeOf(e), 'registration_source_unavailable'); }
    assert.equal(existsSync(d), false);
  });

  await check('registration and row limits are registration_limit_exceeded', async () => {
    const many = Array.from({ length: MAX_REGISTRATIONS + 1 }, (_, i) => cm(`idp-registration-fixture-owner-${i}`, `${HEADER}\n`));
    assert.equal(await collectCode(many), 'registration_limit_exceeded');
    const rows = Array.from({ length: MAX_CLIENT_MAP_ROWS + 1 }, (_, i) => `fixture-prod-${i},fixture-preprod-${i}`).join('\n');
    assert.equal(await collectCode([cm('idp-registration-fixture-owner-a', `${HEADER}\n${rows}\n`)]), 'registration_limit_exceeded');
  });

  await check('pagination is bounded and an expired token restarts discovery', async () => {
    const pageCode = async (fetchPage, opts) => { try { await collectPages(fetchPage, opts); } catch (e) { return codeOf(e); } throw new Error('expected failure'); };
    const item = { metadata: { name: 'fixture' } };
    const twoPages = async token => ({ status: 200, body: JSON.stringify({ items: token ? [] : [item], metadata: token ? {} : { continue: 'tok' } }) });
    assert.equal((await collectPages(twoPages)).length, 1, 'continue token is followed');
    let expired = true;
    const restarts = await collectPages(async token => {
      if (token === 'tok' && expired) { expired = false; return { status: 410, body: '' }; }
      return { status: 200, body: JSON.stringify({ items: [item], metadata: {} }) };
    });
    assert.equal(restarts.length, 1, 'a 410 restarts discovery from the first page');
    const itemB = { metadata: { name: 'fixture-b' } };
    const responses = [
      { status: 200, body: JSON.stringify({ items: [item], metadata: { continue: 'tok' } }) },
      { status: 410, body: '' },
      { status: 200, body: JSON.stringify({ items: [itemB], metadata: {} }) },
    ];
    let n = 0;
    const restarted = await collectPages(async () => responses[Math.min(n++, responses.length - 1)]);
    assert.deepEqual(restarted, [itemB], 'a 410 after accumulated items discards them instead of duplicating');
    assert.equal(await pageCode(async () => ({ status: 403, body: '' })), 'registration_source_unavailable');
    assert.equal(await pageCode(async () => ({ status: 410, body: '' }), { maxRestarts: 1 }), 'registration_source_unavailable');
    assert.equal(await pageCode(async () => ({ status: 200, body: '{}' }), { deadline: Date.now() - 1 }), 'registration_source_unavailable');
    assert.equal(await pageCode(async () => ({ status: 200, body: 'not json' })), 'registration_source_unavailable');
  });

  await check('one abort signal and one deadline cover every collection request', async () => {
    const dir = tmp();
    try {
      let listOpts; let getOpts;
      await collectRegistrations({
        dir,
        list: async opts => { listOpts = opts; return []; },
        get: async opts => { getOpts = opts; return authorityCm(['fixture-owner-a,fixture-alpha,fixture-alpha-preprod']); },
      });
      assert.ok(listOpts.signal instanceof AbortSignal && getOpts.signal instanceof AbortSignal, 'both the list and the authority get carry a signal');
      assert.equal(listOpts.signal, getOpts.signal, 'one shared abort signal covers every request');
      assert.ok(listOpts.deadline > Date.now() && listOpts.deadline <= Date.now() + COLLECT_DEADLINE_MS, 'the deadline stays within the 30 s budget');
      assert.equal(getOpts.deadline, listOpts.deadline, 'the deadline is shared, not per request');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    // A slow-drip request is aborted at the deadline and fails closed.
    const root = tmp();
    try {
      const tokenPath = join(root, 'token'); const caPath = join(root, 'ca.crt');
      writeFileSync(tokenPath, 'synthetic-token'); writeFileSync(caPath, 'synthetic-ca');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('deadline')), 50);
      let seen;
      const hanging = (opts, path, timeoutMs) => new Promise((resolve, reject) => {
        seen = { signal: opts.signal, timeoutMs };
        opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      const code = await (async () => {
        try { await listConfigMaps({ request: hanging, signal: controller.signal, deadline: Date.now() + 50, tokenPath, caPath }); }
        catch (e) { return codeOf(e); }
        throw new Error('expected failure');
      })();
      clearTimeout(timer);
      assert.equal(code, 'registration_source_unavailable', 'an aborted request fails closed');
      assert.equal(seen.signal, controller.signal, 'the request carries the shared abort signal');
      assert.ok(seen.timeoutMs <= 50, `the per-request timeout respects the remaining deadline, got ${seen.timeoutMs}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await check('snapshot verifier accepts the collector output and rejects tampering', async () => {
    const d = tmp();
    try {
      await collect([cm('idp-registration-fixture-owner-a')], d);
      assert.equal(verify(d).status, 0, 'collector output must verify');
      writeFileSync(join(d, 'client-map.csv'), `${HEADER}\nfixture-alpha,fixture-alpha-tampered\n`);
      assert.notEqual(verify(d).status, 0, 'checksum tampering must fail');
      await collect([cm('idp-registration-fixture-owner-a')], d);
      writeFileSync(join(d, 'extra'), 'x');
      assert.notEqual(verify(d).status, 0, 'extra file must fail');
      rmSync(join(d, 'extra'));
      rmSync(join(d, 'SHA256SUMS'));
      assert.notEqual(verify(d).status, 0, 'missing manifest must fail');
      await collect([cm('idp-registration-fixture-owner-a', `${HEADER}\n`)], d, authorityFor([cm('idp-registration-fixture-owner-a')]));
      assert.equal(verify(d).status, 0, 'header-only map must verify');
      await collect([cm('idp-registration-fixture-owner-a')], d);
      writeFileSync(join(d, 'source-snapshot.json'), readFileSync(join(d, 'source-snapshot.json'), 'utf8').replace('"client_map_rows":1', '"client_map_rows":9'));
      spawnSync('sh', ['-c', 'cd "$1" && sha256sum client-map.csv source-snapshot.json > SHA256SUMS', 'sh', d]);
      assert.notEqual(verify(d).status, 0, 'snapshot counts must agree with the CSV rows');
      writeFileSync(join(d, 'client-map.csv'), '');
      spawnSync('sh', ['-c', 'cd "$1" && sha256sum client-map.csv source-snapshot.json > SHA256SUMS', 'sh', d]);
      assert.notEqual(verify(d).status, 0, 'zero-byte map must fail even with matching checksum');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  await check('the collector entrypoint runs when spawned through a symlink (ConfigMap mount)', async () => {
    const root = tmp();
    try {
      // A ConfigMap mount exposes every file as a symlink into ..data; Node
      // resolves the entry module to its realpath, so the entrypoint guard
      // must compare realpaths — a plain resolve() skips main() entirely.
      const overlay = join(process.cwd(), 'deploy/k8s/overlays/preprod/idp-identity-sync');
      const dataDir = join(root, '..data'); const mnt = join(root, 'sql');
      mkdirSync(dataDir, { recursive: true }); mkdirSync(mnt, { recursive: true });
      for (const mod of ['registration-collector.mjs', 'registration-kube.mjs', 'registration-validation.mjs', 'registration-snapshot.mjs'])
        symlinkSync(join(overlay, mod), join(mnt, mod));
      // Preload mock for node:https: answers the labelled list and the authority
      // get with synthetic objects, no cluster needed.
      writeFileSync(join(root, 'preload.mjs'), [
        "import https from 'node:https';",
        "import { EventEmitter } from 'node:events';",
        `const registration = { metadata: { name: 'idp-registration-fixture-owner-a', namespace: '${REGISTRATION_NAMESPACE}', resourceVersion: '11', labels: { 'sentropic.io/idp-client-map': 'true' }, annotations: { 'sentropic.io/registration-owner': 'fixture-owner-a', 'sentropic.io/registration-version': '1' } }, data: { 'client-map.csv': ${JSON.stringify(`${HEADER}\nfixture-alpha,fixture-alpha-preprod\n`)} } };`,
        `const authority = { metadata: { name: 'registration-authority', namespace: '${REGISTRATION_NAMESPACE}' }, data: { 'client-map-authority.csv': 'owner_id,prod_client_id,preprod_client_id\\nfixture-owner-a,fixture-alpha,fixture-alpha-preprod\\n' } };`,
        'https.request = (opts, cb) => {',
        '  const req = new EventEmitter();',
        '  req.end = () => {',
        '    const res = new EventEmitter();',
        '    res.statusCode = 200;',
        '    process.nextTick(() => {',
        '      cb(res);',
        "      const body = opts.path.includes('/configmaps/registration-authority') ? JSON.stringify(authority) : JSON.stringify({ items: [registration], metadata: {} });",
        "      res.emit('data', Buffer.from(body));",
        "      res.emit('end');",
        '    });',
        '  };',
        '  req.destroy = () => {};',
        '  return req;',
        '};',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'token'), 'synthetic-token');
      writeFileSync(join(root, 'ca.crt'), 'synthetic-ca');
      const reg = join(root, 'registration');
      const result = spawnSync(process.execPath, [join(mnt, 'registration-collector.mjs')], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${join(root, 'preload.mjs')}`,
          REGISTRATION_DIR: reg,
          TERMINATION_LOG: join(root, 'termination-log'),
          REGISTRATION_TOKEN_PATH: join(root, 'token'),
          REGISTRATION_CA_PATH: join(root, 'ca.crt'),
          KUBERNETES_SERVICE_HOST: '127.0.0.1',
          KUBERNETES_SERVICE_PORT: '443',
        },
      });
      assert.equal(result.status, 0, `spawned collector must succeed: ${result.stderr}`);
      assert.match(result.stdout, /"outcome":"collected","registration_sources":1,"client_map_rows":1/);
      assert.equal(readFileSync(join(reg, 'client-map.csv'), 'utf8'), `${HEADER}\nfixture-alpha,fixture-alpha-preprod\n`, 'the spawned collector must write the snapshot');
      assert.equal(verify(reg).status, 0, 'the spawned collector output must verify');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  return passed;
}
