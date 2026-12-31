import { describe, expect, it } from 'vitest';
import { authorizePath, createOauthClient } from '../__fixtures__/oauth-fixtures.js';
import { oauthChallenge, publicTokenRequest } from '../__fixtures__/oauth-flow-fixtures.js';
import { refreshFixture } from './refresh-fixtures.js';
import { validateRedirectUri } from '../../src/index.js';

const ENTRY = 'http://127.0.0.1/oauth/callback/{callback-id}';
const ID = 'Ab3_-Zz9Ab3_-Zz9Ab3_-Z';
const MUSE = `http://127.0.0.1:5000/oauth/callback/${ID}`;
const AGY_CALLBACK = 'https://antigravity.google/oauth-callback';
const row = (redirectUris: string[], tokenEndpointAuthMethod = 'none') =>
  createOauthClient({ redirectUris, tokenEndpointAuthMethod, clientSecretHash: null });
const pages = row(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback',
  'http://127.0.0.1/callback', 'http://localhost:33418/callback', 'http://127.0.0.1/callback/dVofgff1j-l4', ENTRY]);
const h2aCli = row(['http://127.0.0.1/callback']);
const agy = row([AGY_CALLBACK]);

describe('return addresses of command-line agents', () => {
  it.each([
    'http://127.0.0.1:1455/callback', 'http://127.0.0.1:47823/callback', 'http://localhost:33418/callback',
    'http://127.0.0.1:5000/callback/dVofgff1j-l4', MUSE, 'http://127.0.0.1:5001/oauth/callback/0000000000000000000000',
  ])('accepts %s for pages-mcp', (uri) => {
    expect(validateRedirectUri(pages, uri)).toBeNull();
  });

  it.each([
    ['localhost on another port', 'http://localhost:33419/callback'],
    ['another 12-character suffix', 'http://127.0.0.1:5000/callback/oR3tAGjv5qe4'],
    ['22 characters under /callback', `http://127.0.0.1:5000/callback/${ID}`],
    ['21 characters', MUSE.slice(0, -1)],
    ['23 characters', `${MUSE}A`],
    ['a dot', `${MUSE.slice(0, -1)}.`],
    ['a percent escape counted raw', `${MUSE.slice(0, -3)}%41`],
    ['a percent escape counted decoded', `${MUSE.slice(0, -1)}%41`],
    ['an equals sign', `${MUSE.slice(0, -1)}=`],
    ['a line feed in place of a character', `${MUSE.slice(0, -1)}\n`],
    ['a trailing line feed', `${MUSE}\n`],
    ['a trailing slash', `${MUSE}/`],
    ['one more segment', `${MUSE}/x`],
    ['a query', `${MUSE}?x=1`],
    ['a fragment', `${MUSE}#f`],
    ['no segment', 'http://127.0.0.1:5000/oauth/callback'],
    ['an empty segment', 'http://127.0.0.1:5000/oauth/callback/'],
    ['localhost', MUSE.replace('127.0.0.1', 'localhost')],
    ['127.0.0.2', MUSE.replace('127.0.0.1', '127.0.0.2')],
    ['a longer host', MUSE.replace('127.0.0.1', '127.0.0.1.evil.test')],
    ['credentials', MUSE.replace('127.0.0.1', 'a@127.0.0.1')],
    ['IPv6 loopback', MUSE.replace('127.0.0.1', '[::1]')],
    ['https', MUSE.replace('http:', 'https:')],
    ['no port', MUSE.replace(':5000', '')],
    ['a zero-padded port', MUSE.replace(':5000', ':05000')],
    ['a dot segment', MUSE.replace('/oauth/', '/x/../oauth/')],
    ['the marker itself', ENTRY],
    ['the marker itself with a port', ENTRY.replace('127.0.0.1', '127.0.0.1:5000')],
    ['the agy address', AGY_CALLBACK],
  ])('refuses %s for pages-mcp', (_label, uri) => {
    expect(validateRedirectUri(pages, uri)).not.toBeNull();
  });

  it('refuses both suffixes for a row without them', () => {
    expect(validateRedirectUri(h2aCli, 'http://127.0.0.1:5000/callback/dVofgff1j-l4')).not.toBeNull();
    expect(validateRedirectUri(h2aCli, MUSE)).not.toBeNull();
  });

  it('accepts only the exact address of agy on its own row', () => {
    expect(validateRedirectUri(agy, AGY_CALLBACK)).toBeNull();
    for (const uri of [`${AGY_CALLBACK}/x`, 'https://antigravity.google.evil.test/oauth-callback']) {
      expect(validateRedirectUri(agy, uri)).not.toBeNull();
    }
  });

  it('ignores the marker of a confidential client and a marker in any other place', () => {
    expect(validateRedirectUri(row([ENTRY], 'client_secret_basic'), MUSE)).not.toBeNull();
    for (const [entry, uri] of [
      ['http://127.0.0.1:5000/oauth/callback/{callback-id}', MUSE],
      ['http://localhost/oauth/callback/{callback-id}', MUSE.replace('127.0.0.1', 'localhost')],
      ['http://[::1]/oauth/callback/{callback-id}', MUSE.replace('127.0.0.1', '[::1]')],
      ['http://127.0.0.1/{callback-id}', `http://127.0.0.1:5000/${ID}`],
      ['http://127.0.0.1/{callback-id}/callback', `http://127.0.0.1:5000/${ID}/callback`],
      ['http://127.0.0.1/cb?id={callback-id}', `http://127.0.0.1:5000/cb?id=${ID}`],
      ['https://client.test/{callback-id}', `https://client.test/${ID}`],
    ]) expect(validateRedirectUri(row([entry]), uri)).not.toBeNull();
  });

  it('binds the code to the full address, callback id included', async () => {
    const f = await refreshFixture();
    Object.assign(f.client, { tokenEndpointAuthMethod: 'none', clientSecretHash: null, redirectUris: [ENTRY] });
    const authorize = await f.router.request(authorizePath({ code_challenge: oauthChallenge, redirect_uri: MUSE,
      resource: 'https://resource.test/mcp', scope: 'profile offline_access' }));
    const location = new URL(authorize.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(MUSE);
    const exchange = (redirect_uri: string) => publicTokenRequest(f.router, { client_id: 'example-rp',
      code: location.searchParams.get('code')!, redirect_uri });
    expect((await exchange(MUSE.replace(ID, '0'.repeat(22)))).status).toBe(400);
    expect((await exchange(MUSE)).status).toBe(200);
  });
});
