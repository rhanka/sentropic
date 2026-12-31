import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RADAR_ARTIFACTS_PROFILE, compileArtifactsProfile } from '@sentropic/artifacts/mcp-core';
import { createDomainRegister, createMemoryDomainsStore, createPostgresDomainsStore, domainLines,
  type Domain, type DomainsStore } from '@sentropic/cluster-mesh/domains';
import { createPagesArtifactRoutes, pagesMcpPath, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import type { DomainTools } from '../server/v1/domain-tools.ts';
import { ownDomainMigration } from '../server/v1/migrations/deploy.ts';
import { createDomainDirectory } from '../server/v1/own-domains.ts';
import type { PublicPages } from '../server/v1/public-pages.ts';
import { createDeployDatabase } from './fixtures/v0/deploy-database.ts';

const site = 'https://preprod.pages.sent-tech.ca';
const entryHost = new URL(site).host;
const name = 'www.example.com';
const ownerId = 'a0000000-0000-4000-8000-000000000001';
const otherId = 'a0000000-0000-4000-8000-000000000002';
const set = 'artifacts_set_domain', get = 'artifacts_get_domain', remove = 'artifacts_remove_domain';
const read = 'pages:artifacts:read', write = 'pages:artifacts:write';

function fixture(enabled = true, readOnly = false, pg?: { store: DomainsStore; waitForDns(): Promise<void> }) {
  const state = { now: Date.now(), labels: [] as string[], alias: undefined as string | undefined,
    lookups: 0, certificates: 0, public: true };
  const register = createDomainRegister({ store: pg?.store ?? createMemoryDomainsStore(), scope: 'pages-test', refused: ['sent-tech.ca'],
    clock: () => new Date(state.now), dns: { async look() {
      state.lookups += 1;
      if (pg) await pg.waitForDns();
      return { status: 'answered', address: 'right', labels: state.alias ? [...state.labels, state.alias] : state.labels,
        ipv6Elsewhere: false, certificateAllowed: true, seen: [
          ...state.labels.map((value) => ({ name: '_sentropic-pages.' + name, type: 'TXT' as const, value })),
          ...(state.alias ? [{ name, type: 'CNAME' as const, value: state.alias }] : []),
        ] };
    } } });
  const directory = createDomainDirectory(register);
  const domains: DomainTools = {
    register, refresh: directory.refresh, entryHost, entryAddress: async () => null,
    async certificate(record: Domain) {
      state.certificates += 1;
      return (await register.noteCertificate(record.id, new Date(state.now + 30 * 86_400_000).toISOString())) ?? record;
    },
    lines: (record: Domain) => [...domainLines({ name: record.name, label: record.label, entryHost,
      address: '', proofPrefix: '_sentropic-pages' })],
  };
  const publicPages = { publicPage: async (artifactId: string) => state.public
    ? { artifactId, visibility: 'public', ownerId: 'owner', releaseId: ownerId } : undefined } as PublicPages;
  const host = {
    profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE), storageScopeId: 'pages-test',
    actor: async (req: Request) => {
      const sub = req.headers.get('x-test-account');
      return { iss: site, sub, admin: sub === 'administrator', scopes: req.headers.get('x-test-scopes')!.split(' ') };
    },
    invoke: async (_tool: string, { artifactId }: { artifactId: string }, { sub }: { sub: string }) => ({
      ok: true, result: { status: 200, body: { permissions: { read: true, comment: sub === 'commenter',
        write: artifactId === ownerId && sub === 'owner' || artifactId === otherId && sub === 'other' } } },
    }),
  } as unknown as PagesArtifactHost;
  const route = createPagesArtifactRoutes(host, readOnly, false, null, null, null, publicPages, null, enabled ? domains : null);
  async function call(tool?: string, args = {}, account = 'owner', scopes = read + ' ' + write, language = 'en') {
    const request = new Request(site + pagesMcpPath, { method: 'POST', headers: { Authorization: 'Bearer fixture',
      'x-test-account': account, 'x-test-scopes': scopes, 'Accept-Language': language } });
    const response = await route(request, async (take) => take({ jsonrpc: '2.0', id: 1,
      ...(tool ? { method: 'tools/call', params: { name: tool, arguments: args } } : { method: 'tools/list' }) }, () => {}));
    if (response!.status !== 200) return response!.status;
    const body = await response!.json();
    return body.result?.structuredContent ?? body.result?.tools ?? body.error;
  }
  return { call, state, page: directory.page, register };
}

test('only the owner can use the domain tools even with a named grant or administrator access', async () => {
  const { call } = fixture();
  for (const account of ['reader', 'commenter', 'administrator']) {
    for (const tool of [set, get, remove]) {
      assert.equal((await call(tool, tool === get ? { artifactId: ownerId } : { artifactId: ownerId, domain: name }, account)).code,
        'not_found', account);
    }
  }
  assert.equal(await call(set, { artifactId: ownerId, domain: name }, 'owner', read), 403);
  assert.equal(await call(get, { artifactId: ownerId }, 'owner', write), 403);
  assert.equal(await fixture(true, true).call(remove, { artifactId: ownerId, domain: name }), 503);
  assert.equal((await fixture(false).call(get)).code, -32602);
  const french = await call(undefined, {}, 'owner', read, 'fr-CA');
  assert.match(french.find(({ name }: { name: string }) => name === get).description, /Consultez le domaine/);
  assert.ok(!french.some(({ name }: { name: string }) => name === set || name === remove));
});

test('DNS proof moves a name between two owners, private pages keep their name, and removal is immediate', async () => {
  const { call, state, page } = fixture();
  const a = { artifactId: ownerId, domain: 'WWW.EXAMPLE.COM.' };
  const b = { artifactId: otherId, domain: name };
  const [first, second] = await Promise.all([call(set, a), call(set, b, 'other')]);
  assert.deepEqual([first.status, first.domain, first.state, second.state], ['changed', name, 'waiting_dns', 'waiting_dns']);
  assert.equal(first.records.length, 1);
  assert.notEqual(first.records[0].value, second.records[0].value);
  assert.equal(page(name), undefined);
  await call(set, a);
  assert.equal(state.lookups, 0);
  state.now += 21_000;
  const firstLabel = first.records[0].value.split('.')[0];
  const secondLabel = second.records[0].value.split('.')[0];
  state.labels = [firstLabel];
  assert.equal((await call(set, a)).state, 'active');
  assert.equal(page(name), ownerId);
  await call(set, a);
  assert.equal(state.certificates, 1);
  state.public = false;
  assert.equal((await call(set, a)).code, 'not_public');
  assert.equal((await call(get, { artifactId: ownerId })).domains[0].problem, 'not_public');
  state.public = true;
  state.labels = [firstLabel, secondLabel];
  const conflict = await call(set, b, 'other');
  assert.equal(conflict.problem, 'two_labels');
  assert.ok(conflict.message.includes(firstLabel) && conflict.message.includes(secondLabel));
  assert.equal(page(name), ownerId);
  state.now += 21_000;
  state.labels = [secondLabel];
  assert.equal((await call(set, b, 'other')).state, 'active');
  assert.equal(page(name), otherId);
  assert.equal((await call(get)).domains[0].state, 'ended');
  state.public = false;
  assert.equal((await call(remove, b, 'other')).status, 'changed');
  assert.equal((await call(remove, b, 'other')).status, 'unchanged');
  assert.equal(page(name), undefined);
});

test('the set tool refuses malformed arguments, non-hosts and platform names', async () => {
  const { call, state } = fixture();
  for (const language of ['fr', 'en']) {
    for (const [args, field] of [[{ domain: name }, 'artifactId'], [{ artifactId: ownerId, domain: 1 }, 'domain'],
      [{ artifactId: ownerId, domain: name, extra: true }, 'extra']] as const) {
      const invalid = await call(set, args, 'owner', read + ' ' + write, language);
      assert.equal(invalid.code, 'invalid_request');
      assert.match(invalid.message, language === 'fr' ? /^Vérifiez/ : /^Check/);
      assert.ok(invalid.message.includes(`"${field}"`));
    }
  }
  for (const domain of ['https://example.com', '*.example.com', 'localhost']) {
    assert.equal((await call(set, { artifactId: ownerId, domain })).code, 'invalid_domain');
  }
  for (const domain of ['owners.example.test', 'sent-tech.ca', 'doc.preprod.pages.sent-tech.ca']) {
    assert.equal((await call(set, { artifactId: ownerId, domain })).code, 'domain_not_allowed');
  }
  assert.equal(state.lookups, 0);
});

test('a foreign CNAME names the current destination and the DNS line to restore in either language', async () => {
  const { call, state } = fixture();
  const args = { artifactId: ownerId, domain: name };
  const first = await call(set, args);
  const expected = first.records[0].value;
  const label = expected.split('.')[0];
  state.now += 21_000;
  state.labels = [label];
  state.alias = label + '.proxy.example.net';
  await call(set, args);
  for (const language of ['fr', 'en']) {
    const { domains: [domain] } = await call(get, { artifactId: ownerId }, 'owner', read, language);
    assert.equal(domain.problem, 'two_labels');
    assert.match(domain.message, language === 'fr' ? /Rétablissez/ : /Restore/);
    assert.ok(domain.message.includes(state.alias));
    assert.ok(domain.message.includes(`${name} CNAME ${expected}`));
  }
});

test('two simultaneous proofs on PostgreSQL leave one holder and both MCP calls succeed',
  { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 30_000 }, async (t) => {
    const { owner, server } = await createDeployDatabase(t, 'pages_domain_race');
    await owner.query(ownDomainMigration().installSql);
    const store = createPostgresDomainsStore({ schema: 'pages_app', executor: { execute: ({ text, values }) =>
      server.query(text, [...values]) } });
    // Both checks must reach DNS before either can write its proof.
    let open = () => {};
    const barrier = { promise: new Promise<void>((resolve) => { open = resolve; }), resolve: () => open() };
    t.signal.addEventListener('abort', () => barrier.resolve(), { once: true });
    let lookups = 0;
    const waitForDns = () => {
      if (++lookups === 2) barrier.resolve();
      return barrier.promise;
    };
    const clients = [fixture(true, false, { store, waitForDns }), fixture(true, false, { store, waitForDns })];
    const accounts = ['owner', 'other'];
    const args = [ownerId, otherId].map(artifactId => ({ artifactId, domain: name }));
    const submit = () => Promise.all(clients.map(({ call }, i) => call(set, args[i], accounts[i])));
    const pending = await submit();
    assert.notEqual(pending[0].records[0].value, pending[1].records[0].value);
    for (const [i, { state }] of clients.entries()) {
      state.now += 21_000;
      state.labels = [pending[i].records[0].value.split('.')[0]];
    }
    for (const reply of await submit()) assert.equal(reply.status, 'unchanged');
    assert.equal(lookups, 2);
    const held = await clients[0].register.held();
    assert.equal(held.length, 1);
    assert.equal(held[0].name, name);
    assert.ok([ownerId, otherId].some(id => held[0].target === 'page:' + id));
  });
