/** Workstation clients by configuration: the variable and the row values. No network and no database. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { db } from '../../src/db/client';
import { buildOAuthClientRegistration } from '../../src/scripts/oauth-register-client';
import { buildDisabledOAuthClientDocumentEnv } from '../../src/services/auth/oauth-client-documents';
import {
  disabledWorkstationClientValues, parseWorkstationClients, startWorkstationClients, workstationClientValues,
} from '../../src/services/auth/oauth-workstation-clients';

const resource = 'https://preprod.remote.sent-tech.ca/enrolment/v1';
const good = { clientId: 'remote-workstation', resource };
const parse = (value: unknown) => parseWorkstationClients(JSON.stringify(value));

describe('OAUTH_WORKSTATION_CLIENTS_JSON', () => {
  it('accepts up to eight clients and treats an absent variable as none', () => {
    expect(parseWorkstationClients(undefined)).toEqual([]);
    expect(parse([])).toEqual([]);
    const eight = Array.from({ length: 8 }, (_, i) => ({ clientId: `remote-workstation-${i}`, resource }));
    expect(parse([good, ...eight.slice(1)])).toHaveLength(8);
    expect(parse([{ ...good, resource: 'https://remote.example.test:8443' }])).toHaveLength(1);
    expect(() => parse([good, ...eight])).toThrow(/^OAUTH_WORKSTATION_CLIENTS_JSON must be a JSON array of at most eight/);
  });

  it.each(['', ' ', '{', '{}', 'null'])('names the variable for %j', (text) => {
    expect(() => parseWorkstationClients(text)).toThrow(/^OAUTH_WORKSTATION_CLIENTS_JSON must be/);
  });

  it.each([
    ['clientId', { clientId: 'remote' }], ['clientId', { clientId: 'remote-workstation-' }],
    ['clientId', { clientId: 'remote-workstation-A' }], ['clientId', { clientId: `remote-workstation-${'a'.repeat(33)}` }],
    ['clientId', { clientId: 'remote-workstation\n' }], ['clientId', { clientId: 7 }],
    ['clientId', { clientId: 'remote-workstation' }],
    ...['http://remote.example.test', 'https://a:b@remote.example.test', `${resource}?`, `${resource}#`, `${resource}/`,
      'https://remote.example.test/', 'https://Remote.example.test', ' https://remote.example.test', 'remote', '', 7,
    ].map((value) => ['resource', { resource: value }]),
  ] as [string, object][])('names the index and %s for %j', (field, change) => {
    expect(() => parse([good, { clientId: 'remote-workstation-b', resource, ...change }]))
      .toThrow(new RegExp(`^OAUTH_WORKSTATION_CLIENTS_JSON\\[1\\]\\.${field} `));
  });

  it.each([null, 'remote-workstation', [], { ...good, name: 'x' }])('refuses the shape of %j by index', (item) => {
    expect(() => parse([item])).toThrow(/^OAUTH_WORKSTATION_CLIENTS_JSON\[0\]/);
  });

  it('refuses an invalid value before any database access', async () => {
    await expect(startWorkstationClients('[{}]')).rejects.toThrow(/^OAUTH_WORKSTATION_CLIENTS_JSON\[0\]/);
  });
});

describe('a start without the variable', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const startWithReadError = (error: Error) => {
    const limit = () => Promise.reject(error);
    vi.spyOn(db, 'select').mockReturnValue({ from: () => ({ where: () => ({ limit }) }) } as never);
    return startWorkstationClients(undefined);
  };

  it('stops when the client table cannot be read, except when it does not exist yet', async () => {
    const wrapped = (code: string) => new Error('Failed query', { cause: Object.assign(new Error(code), { code }) });
    for (const code of ['ECONNREFUSED', '57P03', '42501']) {
      await expect(startWithReadError(wrapped(code))).rejects.toThrow('Failed query');
    }
    await expect(startWithReadError(wrapped('42P01'))).resolves.toBeUndefined();
  });
});

describe('workstation client values', () => {
  const built = (source: NodeJS.ProcessEnv) => {
    const { createdAt: _created, id: _id, updatedAt: _updated, ...values } = buildOAuthClientRegistration(source);
    return { ...values, clientMetadataCheckedAt: null, clientMetadataDocumentDigest: null,
      clientMetadataDocumentUrl: null, ownerUserId: null, refreshMaxSessionAgeSeconds: null };
  };

  it('match the registration builder', () => {
    expect(workstationClientValues(good)).toEqual(built({
      OAUTH_CLIENT_ID: good.clientId, OAUTH_CLIENT_NAME: 'Remote workstation', OAUTH_CLIENT_TOKEN_AUTH: 'none',
      OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback', OAUTH_CLIENT_SCOPES: 'openid',
      OAUTH_CLIENT_RESOURCE_INDICATORS: resource, OAUTH_CLIENT_REQUIRE_TENANT: 'false',
      OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'false', OAUTH_CLIENT_TENANT_ID: 'sentropic',
    }));
  });

  it('match the disabled form of a withdrawn document client, and stay the same when disabled again', () => {
    const disabled = disabledWorkstationClientValues(workstationClientValues(good));
    expect(disabled).toEqual(built({
      ...buildDisabledOAuthClientDocumentEnv(workstationClientValues(good)), OAUTH_CLIENT_TENANT_ID: 'sentropic',
    }));
    expect(disabledWorkstationClientValues(disabled)).toEqual(disabled);
  });
});
