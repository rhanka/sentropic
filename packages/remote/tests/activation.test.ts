import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import {
  clientProfilePath, exportClientProfile, siteConnection, siteConnectionPath, workstationRegistration,
  type SiteConnection, type WorkstationRegistration,
} from '../src/config/client-profile.ts';
import { mountEnrollment } from '../src/server/enrollment-routes.ts';
import type { Enrollment } from '../src/server/enrollment-store.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readRemoteConfig } from '../src/config/startup.ts';
import { createRemoteHealth, RemoteMutationUnavailable } from '../src/health/probes.ts';
import { remoteMounts } from '../src/ports/remote.ts';
import { activationFixture, preprodConfig } from './fixtures/config/activation.ts';

test('should export only the pinned h2a #1182 profile and preserve the enterprise port', () => {
  const site = {
    ...preprodConfig, REMOTE_CLUSTER_PROFILE: 'enterprise', REMOTE_MESH_ID: 'mesh-acme',
    REMOTE_TENANT_ID: 'tenant-acme', REMOTE_PUBLIC_ORIGIN: 'https://remote.acme.example:8443',
    REMOTE_OIDC_REDIRECT_URI: 'https://remote.acme.example:8443/auth/callback',
    REMOTE_OIDC_ISSUER: 'https://id.acme.example/realms/main', REMOTE_OIDC_CLIENT_ID: 'browser-client',
  };
  const now = Date.now();
  const config = readRemoteConfig(site);
  const client = {
    clusterId: 'acme-cluster-1', revision: 3, expiresAt: new Date(now + 60000).toISOString(),
    oauthClientId: 'h2a-remote', audience: site.REMOTE_PUBLIC_ORIGIN, scopes: ['openid', 'offline_access', 'remote:enrol'],
  };
  const { bytes, sha256 } = exportClientProfile(config, client, now);
  assert.equal(sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(JSON.parse(bytes), {
    version: 1, profile: 'enterprise', meshId: 'mesh-acme', tenantId: 'tenant-acme',
    publicOrigin: site.REMOTE_PUBLIC_ORIGIN, issuer: site.REMOTE_OIDC_ISSUER, subjectClaim: 'sub',
    trunkUrl: 'wss://remote.acme.example:8443/trunk/v1', ...client,
  });
  for (const change of [
    { clusterId: 'a'.repeat(129) }, { clusterId: 'a:b' }, { audience: 'https://example.org/?' },
    { revision: -1 }, { revision: 1.5 }, { clusterId: '' }, { scopes: [] }, { scopes: ['openid bad'] },
    { expiresAt: new Date(now).toISOString() }, { expiresAt: 'invalid' }, { oauthClientId: 'browser-client' },
    { audience: 'http://other.example' }, { subjectClaim: 'name' }, { trunkUrl: 'wss://other.example/trunk/v1' },
  ]) assert.throws(() => exportClientProfile(config, { ...client, ...change }, now));
  assert.throws(() => exportClientProfile(config, client, NaN));
  assert.doesNotThrow(() => exportClientProfile(config, { ...client, oauthClientId: 'native:remote/1' }, now));
  assert.equal(JSON.parse(exportClientProfile(readRemoteConfig(preprodConfig), client, now).bytes).profile, 'qualification');
});

const workstationSite = { ...preprodConfig, REMOTE_WORKSTATION_CLIENT_ID: 'remote-workstation' };

test('should derive the same profile bytes on every instance within a quarter', async () => {
  const at = (time: string) => workstationRegistration(readRemoteConfig(workstationSite), () => Date.parse(time))!;
  const first = at('2027-01-01T00:00:00.000Z');
  assert.equal(first.profile(), JSON.stringify({
    version: 1, profile: 'qualification', clusterId: 'remote-preprod', meshId: 'remote-preprod', tenantId: 'sentropic',
    publicOrigin: 'https://preprod.remote.sent-tech.ca', issuer: preprodConfig.REMOTE_OIDC_ISSUER,
    trunkUrl: 'wss://preprod.remote.sent-tech.ca/trunk/v1', revision: 20272, expiresAt: '2027-07-01T00:00:00.000Z',
    subjectClaim: 'sub', oauthClientId: 'remote-workstation',
    audience: 'https://preprod.remote.sent-tech.ca/enrolment/v1', scopes: ['openid'],
  }) + '\n');
  assert.equal(at('2027-03-31T23:59:59.999Z').profile(), first.profile());
  for (const [time, revision, expiresAt] of [
    ['2027-04-01T00:00:00.000Z', 20273, '2027-10-01T00:00:00.000Z'],
    ['2027-07-01T00:00:00.000Z', 20274, '2028-01-01T00:00:00.000Z'],
    ['2027-10-01T00:00:00.000Z', 20281, '2028-04-01T00:00:00.000Z'],
    ['2027-12-31T23:59:59.999Z', 20281, '2028-04-01T00:00:00.000Z'],
  ] as const) {
    const profile = JSON.parse(at(time).profile());
    assert.deepEqual([profile.revision, profile.expiresAt], [revision, expiresAt], time);
  }
});

test('should serve the profile of the moment, and none without the option', async () => {
  let now = Date.parse('2027-03-31T23:59:59.999Z');
  const registration = () => workstationRegistration(readRemoteConfig(workstationSite), () => now);
  const sites = [registration(), registration()].map(item => appWithOwner(true, true, 'qualification', item));
  const read = () => Promise.all(sites.map(async app => {
    const response = await app.request(clientProfilePath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.text();
  }));
  const [one, two] = await read();
  assert.equal(one, two);
  now += 1;
  const [later, same] = await read();
  assert.equal(later, same);
  assert.equal(JSON.parse(one!).revision, 20272);
  assert.equal(JSON.parse(later!).revision, 20273);
  assert.equal(workstationRegistration(readRemoteConfig(preprodConfig), () => now), undefined);
  const missing = await appWithOwner(true).request(clientProfilePath);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { code: 'profile-unavailable' });
});

test('should refuse a malformed workstation client, the browser client and the former file option by name', () => {
  const own = { ...preprodConfig, REMOTE_OIDC_ISSUER: 'https://preprod.auth.sent-tech.ca' };
  const foreign = { ...preprodConfig, REMOTE_OIDC_ISSUER: 'https://sent-tech.ca.acme.example' };
  assert.equal(readRemoteConfig({ ...foreign, REMOTE_WORKSTATION_CLIENT_ID: 'native:acme/1' }).workstationClientId, 'native:acme/1');
  assert.throws(() => readRemoteConfig({ ...foreign, REMOTE_WORKSTATION_CLIENT_ID: 'a b' }), /REMOTE_WORKSTATION_CLIENT_ID /);
  assert.equal(readRemoteConfig({ ...own, REMOTE_WORKSTATION_CLIENT_ID: 'remote-workstation-b2' }).workstationClientId,
    'remote-workstation-b2');
  for (const value of ['', 'a b', 'native:acme/1', 'windows-ws-1', 'remote-workstation-', 'remote-workstation\n', preprodConfig.REMOTE_OIDC_CLIENT_ID]) {
    assert.throws(() => readRemoteConfig({ ...own, REMOTE_WORKSTATION_CLIENT_ID: value }),
      /^Error: Invalid Remote configuration: REMOTE_WORKSTATION_CLIENT_ID /);
  }
  assert.throws(() => readRemoteConfig({ ...preprodConfig, REMOTE_CLIENT_PROFILE_PATH: '/profile.json' }),
    /REMOTE_CLIENT_PROFILE_PATH is unsupported/);
});

test('should derive the tier binding and default to 90 days with IP signals unavailable', () => {
  const config = readRemoteConfig({ ...preprodConfig, PATH: '/usr/bin' });
  assert.equal(config.serviceId, 'remote');
  assert.equal(config.meshId, 'remote-preprod');
  assert.equal(config.endpoint, 'wss://preprod.remote.sent-tech.ca/trunk/v1');
  assert.equal(config.maxEnrolmentAgeDays, 90);
  assert.deepEqual(config.enrolmentUsagesEnabled, ['sessions.observe', 'sessions.operate']);
  assert.equal(config.edgeClientIpMode, 'unavailable');
  assert.equal(config.secretRefs.REMOTE_OIDC_CLIENT_SECRET_REF, 'preprod-oidc');
});

test('should offer the link question by default and turn it off only by on or off', () => {
  assert.equal(readRemoteConfig(preprodConfig).trunkLinkQuery, true);
  assert.equal(readRemoteConfig({ ...preprodConfig, REMOTE_TRUNK_LINK_QUERY: 'on' }).trunkLinkQuery, true);
  assert.equal(readRemoteConfig({ ...preprodConfig, REMOTE_TRUNK_LINK_QUERY: 'off' }).trunkLinkQuery, false);
  for (const value of ['', 'true', '0', 'OFF']) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, REMOTE_TRUNK_LINK_QUERY: value }), /REMOTE_TRUNK_LINK_QUERY/);
  }
});

test('should accept configured enrollment usages and reject invalid or observe-less lists', () => {
  for (const [value, expected] of [
    ['sessions.observe', ['sessions.observe']],
    ['sessions.observe,sessions.operate', ['sessions.observe', 'sessions.operate']],
    ['sessions.operate,sessions.observe', ['sessions.operate', 'sessions.observe']],
  ] as const) {
    assert.deepEqual(readRemoteConfig({
      ...preprodConfig, REMOTE_ENROLMENT_USAGES_ENABLED: value,
    }).enrolmentUsagesEnabled, expected);
  }
  for (const value of ['', 'sessions.operate', 'sessions.observe,sessions.observe', 'sessions.observe,artifacts.publish']) {
    assert.throws(() => readRemoteConfig({
      ...preprodConfig, REMOTE_ENROLMENT_USAGES_ENABLED: value,
    }), /REMOTE_ENROLMENT_USAGES_ENABLED/);
  }
});

test('should accept the inclusive enrolment bounds and reject malformed or out-of-range ages', () => {
  for (const age of [7, 90, 365]) {
    assert.equal(readRemoteConfig({
      ...preprodConfig, REMOTE_MAX_ENROLMENT_AGE_DAYS: String(age),
    }).maxEnrolmentAgeDays, age);
  }
  for (const value of ['6', '366', '', '90.0', '9e1', ' 90', '90\n', '+90']) {
    assert.throws(() => readRemoteConfig({
      ...preprodConfig, REMOTE_MAX_ENROLMENT_AGE_DAYS: value,
    }), /REMOTE_MAX_ENROLMENT_AGE_DAYS/);
  }
});

test('should reject removed scoring and salt keys even when empty', () => {
  for (const key of ['REMOTE_ANOMALY_SCORE_THRESHOLD', 'REMOTE_ANOMALY_SCORING', 'REMOTE_ANOMALY_HASH_SALT']) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, [key]: '' }), new RegExp(key));
  }
});

test('should default the server-lot site-login allowlists and leave the clock bound unset', () => {
  const config = readRemoteConfig(preprodConfig);
  assert.deepEqual(config.authAllowedUserIds, ['owner']);
  assert.deepEqual(config.authAllowedStepUpReturnPaths, ['/auth/step-up/done']);
  assert.equal(config.utcErrorBoundMs, undefined);
  assert.equal(config.secretRefs.REMOTE_PREVIOUS_SESSION_KEY_REF, undefined);
});

test('should accept staged server-lot allowlists, rotation ref and bound', () => {
  const config = readRemoteConfig({
    ...preprodConfig,
    REMOTE_AUTH_ALLOWED_USER_IDS: 'owner,owner-2',
    REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS: '/auth/step-up/done,/auth/other',
    REMOTE_PREVIOUS_SESSION_KEY_REF: 'preprod-session-previous',
    REMOTE_UTC_ERROR_BOUND_MS: '250',
  });
  assert.deepEqual(config.authAllowedUserIds, ['owner', 'owner-2']);
  assert.deepEqual(config.authAllowedStepUpReturnPaths, ['/auth/step-up/done', '/auth/other']);
  assert.equal(config.secretRefs.REMOTE_PREVIOUS_SESSION_KEY_REF, 'preprod-session-previous');
  assert.equal(config.utcErrorBoundMs, 250);
});

test('should reject server-lot allowlists that drop the owner or the done page', () => {
  for (const [key, value] of [
    ['REMOTE_AUTH_ALLOWED_USER_IDS', 'someone-else'],
    ['REMOTE_AUTH_ALLOWED_USER_IDS', ''],
    ['REMOTE_AUTH_ALLOWED_USER_IDS', 'own er'],
    ['REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS', '/elsewhere'],
    ['REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS', 'auth/step-up/done'],
    ['REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS', ''],
  ] as const) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, [key]: value }), new RegExp(key));
  }
});

test('should reject a malformed clock bound or rotation ref', () => {
  for (const value of ['0', '251', '', '250.0', ' 250', '+250']) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, REMOTE_UTC_ERROR_BOUND_MS: value }),
      /REMOTE_UTC_ERROR_BOUND_MS/);
  }
  for (const value of ['Preprod-Session-Previous', 'preprod_session', '']) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, REMOTE_PREVIOUS_SESSION_KEY_REF: value }),
      /REMOTE_PREVIOUS_SESSION_KEY_REF/);
  }
});

test('should require compatible tier and OIDC bindings and keep the trusted-proxy mode gated', () => {
  for (const [key, value] of [
    ['REMOTE_MESH_ID', 'mesh/elsewhere'],
    ['REMOTE_CLUSTER_PROFILE', 'production'],
    ['REMOTE_CLUSTER_PROFILE', 'enterprise'],
    ['REMOTE_CLUSTER_PROFILE', 'other'],
    ['REMOTE_PUBLIC_ORIGIN', 'https://preprod.remote.sent-tech.ca/other'],
    ['REMOTE_OIDC_ISSUER', 'http://identity.example.org/remote'],
    ['REMOTE_OIDC_REDIRECT_URI', 'https://remote.sent-tech.ca/auth/callback'],
    ['REMOTE_EDGE_CLIENT_IP_MODE', 'trusted-proxy'],
    ['TRUSTED_PROXY_CIDRS', '192.0.2.0/24'],
  ] as const) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, [key]: value }), new RegExp(key));
  }
  assert.equal(readRemoteConfig({
    ...preprodConfig, REMOTE_EDGE_CLIENT_IP_MODE: 'unavailable',
  }).edgeClientIpMode, 'unavailable');
  assert.equal(readRemoteConfig({
    ...preprodConfig,
    REMOTE_CLUSTER_PROFILE: 'production',
    REMOTE_MESH_ID: 'remote-prod',
    REMOTE_PUBLIC_ORIGIN: 'https://remote.sent-tech.ca',
    REMOTE_OIDC_REDIRECT_URI: 'https://remote.sent-tech.ca/auth/callback',
  }).endpoint, 'wss://remote.sent-tech.ca/trunk/v1');
});

test('should use the enterprise origin and tenant without a hosted fallback', () => {
  const company = {
    ...preprodConfig, REMOTE_CLUSTER_PROFILE: 'enterprise', REMOTE_MESH_ID: 'company-42',
    REMOTE_TENANT_ID: 'org.example', REMOTE_PUBLIC_ORIGIN: 'https://desk.example.org:8443',
    REMOTE_OIDC_REDIRECT_URI: 'https://desk.example.org:8443/auth/callback',
  };
  const config = readRemoteConfig(company);
  assert.equal(config.endpoint, 'wss://desk.example.org:8443/trunk/v1');
  assert.equal(config.meshId, 'company-42');
  assert.equal(config.tenantId, 'org.example');
  for (const key of ['REMOTE_TENANT_ID', 'REMOTE_MESH_ID', 'REMOTE_CLUSTER_PROFILE', 'REMOTE_PUBLIC_ORIGIN']) {
    assert.throws(() => readRemoteConfig({ ...company, [key]: undefined }), new RegExp(key));
  }
  for (const override of [
    { REMOTE_MESH_ID: 'company-preprod' },
    { REMOTE_PUBLIC_ORIGIN: 'https://preprod.example.org' },
    { REMOTE_OIDC_ISSUER: 'https://preprod.identity.example.org' },
  ]) assert.throws(() => readRemoteConfig({ ...company, ...override }), /REMOTE_CLUSTER_PROFILE/u);
});

test('should require names for credential references and keep supplied values out of errors', () => {
  assert.throws(() => readRemoteConfig({
    ...preprodConfig, REMOTE_DB_URL_REF: undefined,
  }), /REMOTE_DB_URL_REF/);
  const value = 'postgres://example-user@example.org/database';
  for (const key of ['REMOTE_DB_URL_REF', 'REMOTE_DB_URL']) {
    assert.throws(() => readRemoteConfig({ ...preprodConfig, [key]: value }), (error: unknown) =>
      error instanceof Error && error.message.includes(key) && !error.message.includes(value));
  }
});

test('should require an audit backend and fail closed on an absent or unknown value', () => {
  assert.throws(() => readRemoteConfig({
    ...preprodConfig, REMOTE_AUDIT_BACKEND: undefined,
  }), /REMOTE_AUDIT_BACKEND/);
  for (const value of ['', 'POSTGRES', 'postgresql', 'pg', 'none', ' http']) {
    assert.throws(() => readRemoteConfig({
      ...preprodConfig, REMOTE_AUDIT_BACKEND: value,
    }), /REMOTE_AUDIT_BACKEND/);
  }
});

test('should bind the postgres audit backend to the writer DSN reference file', () => {
  const config = readRemoteConfig({ ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres' });
  assert.deepEqual(config.audit, {
    backend: 'postgres',
    credentialRef: 'REMOTE_AUDIT_DB_URL_REF',
    credentialPath: '/run/remote/credentials/REMOTE_AUDIT_DB_URL',
  });
  assert.throws(() => readRemoteConfig({
    ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_AUDIT_DB_URL_REF: undefined,
  }), /REMOTE_AUDIT_DB_URL_REF/);
});

test('should require only the active backend references and ignore the other backend', () => {
  // Each backend starts without the other backend's refs.
  const postgres = readRemoteConfig({
    ...preprodConfig,
    REMOTE_AUDIT_BACKEND: 'postgres',
    REMOTE_AUDIT_APPEND_URL_REF: undefined,
    REMOTE_AUDIT_APPEND_CREDENTIAL_REF: undefined,
  });
  assert.equal(postgres.audit.backend, 'postgres');
  assert.equal(postgres.secretRefs.REMOTE_AUDIT_APPEND_URL_REF, undefined);
  assert.equal(postgres.secretRefs.REMOTE_AUDIT_APPEND_CREDENTIAL_REF, undefined);
  // Supplying the inactive refs is allowed and enters no binding.
  assert.deepEqual(readRemoteConfig({ ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres' }).audit,
    postgres.audit);

  const http = readRemoteConfig({
    ...preprodConfig, REMOTE_AUDIT_BACKEND: 'http', REMOTE_AUDIT_DB_URL_REF: undefined,
  });
  assert.equal(http.audit.backend, 'http');
  assert.equal(http.secretRefs.REMOTE_AUDIT_DB_URL_REF, undefined);
  assert.deepEqual(readRemoteConfig({ ...preprodConfig, REMOTE_AUDIT_BACKEND: 'http' }).audit,
    http.audit);

  // Each backend still fails without its own refs.
  for (const key of ['REMOTE_AUDIT_APPEND_URL_REF', 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF']) {
    assert.throws(() => readRemoteConfig({
      ...preprodConfig, REMOTE_AUDIT_BACKEND: 'http', [key]: undefined,
    }), new RegExp(key));
  }
  assert.throws(() => readRemoteConfig({
    ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_AUDIT_DB_URL_REF: undefined,
  }), /REMOTE_AUDIT_DB_URL_REF/);
});

test('should reject a supplied reference name that is not a lowercase secret reference', () => {
  for (const [key, value] of [
    ['REMOTE_AUDIT_APPEND_URL_REF', 'Preprod-Audit-Url'],
    ['REMOTE_AUDIT_APPEND_CREDENTIAL_REF', 'preprod_audit_writer'],
    ['REMOTE_AUDIT_DB_URL_REF', 'preprod/audit-db'],
    ['REMOTE_AUDIT_DB_URL_REF', '-preprod'],
  ] as const) {
    // Enforced on both backends: the binding path and the optional-ref check.
    for (const backend of ['http', 'postgres']) {
      const env: Record<string, string | undefined> = { ...preprodConfig, REMOTE_AUDIT_BACKEND: backend, [key]: value };
      if (backend === 'http') {
        env.REMOTE_AUDIT_DB_URL_REF = 'remote-audit';
        env.REMOTE_AUDIT_APPEND_URL_REF = 'remote-audit';
        env.REMOTE_AUDIT_APPEND_CREDENTIAL_REF = 'remote-audit';
        env[key] = value;
      }
      assert.throws(() => readRemoteConfig(env), new RegExp(key));
    }
  }
});

test('should keep postgres and http bindings apart', () => {
  const binding = (backend: string) => readRemoteConfig({ ...preprodConfig, REMOTE_AUDIT_BACKEND: backend }).audit;
  assert.deepEqual(binding('postgres'), {
    backend: 'postgres',
    credentialRef: 'REMOTE_AUDIT_DB_URL_REF',
    credentialPath: '/run/remote/credentials/REMOTE_AUDIT_DB_URL',
  });
  assert.deepEqual(binding('http'), {
    backend: 'http',
    endpointRef: 'REMOTE_AUDIT_APPEND_URL_REF',
    endpointPath: '/run/remote/credentials/REMOTE_AUDIT_APPEND_URL',
    credentialRef: 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
    credentialPath: '/run/remote/credentials/REMOTE_AUDIT_APPEND_CREDENTIAL',
  });
});

test('should name credential files by key when both HTTP references share one Secret', () => {
  // The manifests name one Secret (remote-audit) for both HTTP credentials.
  // The file names must still be distinct and match the projected keys: with
  // the value as file name both paths collapsed to the same missing file.
  for (const backend of ['http', 'postgres']) {
    const config = readRemoteConfig({ ...preprodConfig, REMOTE_AUDIT_BACKEND: backend });
    if (config.audit.backend === 'http') {
      assert.notEqual(config.audit.endpointPath, config.audit.credentialPath);
      assert.equal(config.audit.endpointPath, '/run/remote/credentials/REMOTE_AUDIT_APPEND_URL');
      assert.equal(config.audit.credentialPath, '/run/remote/credentials/REMOTE_AUDIT_APPEND_CREDENTIAL');
    } else {
      assert.equal(config.audit.credentialPath, '/run/remote/credentials/REMOTE_AUDIT_DB_URL');
    }
  }
  // The five non-audit references are always populated without an assertion.
  // The schema-owning migration reference is not one of them: it lives only
  // on the pre-deploy Job, never on the app pod.
  const config = readRemoteConfig(preprodConfig);
  for (const key of ['REMOTE_OIDC_CLIENT_SECRET_REF', 'REMOTE_SESSION_KEY_REF',
    'REMOTE_REFRESH_NONCE_KEY_REF', 'REMOTE_DB_URL_REF', 'REMOTE_PINNED_NODE_PUBLIC_KEY_REF'] as const) {
    assert.equal(typeof config.secretRefs[key], 'string');
  }
});

test('should expose the frozen root, enrolment, login and trunk mount contract', () => {
  assert.deepEqual(remoteMounts, {
    clusterMesh: { path: '/', mounts: { '/apps': '/' } },
    enrollment: '/enrolment/v1',
    siteLogin: { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } },
    trunk: '/trunk/v1',
  });
});

test('should serve probes for a compatible, ready process', async () => {
  const { checks } = activationFixture();
  const health = createRemoteHealth(readRemoteConfig(preprodConfig), checks);
  for (const path of ['/livez', '/readyz', '/startupz']) {
    assert.equal((await health.probe(new Request('http://remote.test' + path)))?.status, 200);
  }
  assert.equal(await health.probe(new Request('http://remote.test/other')), undefined);
  assert.equal(await health.probe(new Request('http://remote.test/readyz', { method: 'POST' })), undefined);
});

test('should fence mutations immediately and recover when authority and audit recover', async () => {
  const { checks, state, receipts } = activationFixture();
  const health = createRemoteHealth(readRemoteConfig(preprodConfig), checks);
  const append = (receipt: string) => health.runMutation(() => checks.audit.append(receipt));
  const probe = async (path: string) => (await health.probe(new Request('http://remote.test' + path)))?.status;
  await append('before');

  const outages = [
    ['authority', () => { state.authorityReady = false; }, () => { state.authorityReady = true; }],
    ['unavailable-audit', () => { state.audit = 'unavailable'; }, () => { state.audit = 'ready'; }],
    ['broken-audit', () => { state.audit = 'broken'; }, () => { state.audit = 'ready'; }],
  ] as const;
  for (const [name, fail, restore] of outages) {
    fail();
    let ran = false;
    await assert.rejects(health.runMutation(() => { ran = true; }), RemoteMutationUnavailable);
    assert.equal(ran, false);
    // R3-X1: audit outages never turn /readyz 503 — the pod must stay in the
    // Service so kill and the recovery endpoints stay reachable. A placeholder
    // or down auth backend is a configuration problem, so it does 503.
    assert.equal(await probe('/readyz'), name === 'authority' ? 503 : 200);
    assert.equal(await probe('/healthz/control'), 200);
    assert.equal(await probe('/startupz'), name === 'authority' ? 503 : 200);
    assert.equal(await probe('/livez'), 200);
    restore();
    assert.equal(await probe('/readyz'), 200);
    await append(name);
  }
  assert.deepEqual(receipts, ['before', 'authority', 'unavailable-audit', 'broken-audit']);
});

test('should distinguish binding and schema startup checks from database and broker readiness', async () => {
  const { checks, state } = activationFixture();
  const health = createRemoteHealth(readRemoteConfig(preprodConfig), checks);
  const probe = async (path: string) => (await health.probe(new Request('http://remote.test' + path)))?.status;
  const expectedEndpoint = state.authorityEndpoint;
  state.authorityEndpoint = 'wss://remote.sent-tech.ca/trunk/v1';
  assert.equal(await probe('/startupz'), 503);
  assert.equal(await probe('/readyz'), 503);
  await assert.rejects(health.runMutation(() => assert.fail('mutation admitted')), RemoteMutationUnavailable);
  state.authorityEndpoint = expectedEndpoint;

  for (const [key, startupStatus] of [
    ['schemaCompatible', 200],
    ['databaseReady', 200],
    ['accepting', 200],
  ] as const) {
    state[key] = false;
    assert.equal(await probe('/startupz'), startupStatus);
    // R3-X1: /readyz only tracks listener + configuration + not superseded;
    // database and audit failures are control-plane health, not readiness.
    // Only `accepting: false` (drain / superseded) turns it 503.
    assert.equal(await probe('/readyz'), key === 'accepting' ? 503 : 200);
    await assert.rejects(health.runMutation(() => assert.fail('mutation admitted')), RemoteMutationUnavailable);
    state[key] = true;
  }
});

const siteConnectionValues: SiteConnection = {
  endpoint: 'wss://remote.example/trunk/v1',
  meshId: 'site-test',
  tenantId: 'tenant-test',
  enrolmentRef: 'enrol-test',
};

test('should build the typed site connection without any secret or owner id', () => {
  const built = siteConnection(siteConnectionValues);
  assert.deepEqual(built, siteConnectionValues);
  assert.deepEqual(Object.keys(built).sort(), ['endpoint', 'enrolmentRef', 'meshId', 'tenantId']);
});

function appWithOwner(owner: boolean, live = true, profile: 'production' | 'enterprise' | 'qualification' = 'qualification',
  workstation?: WorkstationRegistration) {
  const app = new Hono();
  const enrollment = {
    authority: {
      binding: { meshId: siteConnectionValues.meshId, endpoint: siteConnectionValues.endpoint },
      nowIso: () => '2026-01-01T00:00:00.000Z',
      start: async () => {},
      stop: () => {},
    },
    ownerUserId: 'owner-secret-id',
    enrolmentRef: siteConnectionValues.enrolmentRef,
    serialized: (_ref: string, act: (tx: unknown) => unknown) => act({}),
    initialize: async () => {},
    lookup: async () => undefined,
  } as unknown as Enrollment;
  const siteLogin = {
    verifyOwnerSession: async () => owner ? {
      siteSessionId: 'site-session-1', meshId: siteConnectionValues.meshId, tenantId: siteConnectionValues.tenantId,
      userId: 'owner-secret-id', expiresAt: Date.now() + 60_000,
    } : null,
  };
  const auth = {
    claims: new Map(live ? [['site-session-1', { userId: 'owner-secret-id' }]] : []),
    handle: { policy: { tenantId: siteConnectionValues.tenantId } },
  };
  mountEnrollment(app, enrollment, 'https://remote.example',
    siteLogin as never, auth as never, {} as never, workstation, profile);
  return app;
}

test('should serve the site connection to the signed-in owner without a client profile', async () => {
  const app = appWithOwner(true);
  const res = await app.request(siteConnectionPath);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json() as Record<string, unknown>;
  assert.deepEqual(body, siteConnectionValues);
  assert.equal('command' in body, false);
  assert.equal('ownerUserId' in body, false);
  assert.equal('userId' in body, false);
  assert.equal(JSON.stringify(body).includes('owner-secret-id'), false);
});

test('should cover the site connection path with an edge rule', () => {
  const rules = readFileSync(new URL('../deploy/requests/sentropic-remote.md', import.meta.url), 'utf8');
  const covered = [...rules.matchAll(/Path(Prefix)?\(`([^`]+)`\)/gu)].some(([, prefix, rule]) =>
    prefix ? siteConnectionPath.startsWith(rule) : siteConnectionPath === rule);
  assert.equal(covered, true, siteConnectionPath + ' is covered by an edge rule');
});

test('should refuse the site connection without an owner session', async () => {
  const app = appWithOwner(false);
  const res = await app.request(siteConnectionPath);
  assert.equal(res.status, 401);
});

test('should refuse the site connection when the owner session has no live claims', async () => {
  const app = appWithOwner(true, false);
  const res = await app.request(siteConnectionPath);
  assert.equal(res.status, 401);
});

test('should omit the enrolment reference outside the qualification profile', async () => {
  const app = appWithOwner(true, true, 'production');
  const res = await app.request(siteConnectionPath);
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;
  assert.equal('enrolmentRef' in body, false);
  assert.deepEqual(body, {
    endpoint: siteConnectionValues.endpoint,
    meshId: siteConnectionValues.meshId,
    tenantId: siteConnectionValues.tenantId,
  });
});
