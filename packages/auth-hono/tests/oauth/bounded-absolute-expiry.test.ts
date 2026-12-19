import { decodeJwt } from 'jose';
import { describe, expect, it } from 'vitest';

import { issueTokens, type AuthCodePayload, type AuthHonoPorts } from '../../src/index.js';
import { createOauthClient, createOauthPorts, oauthNow, oauthUser } from '../__fixtures__/oauth-fixtures.js';

const issuer = 'http://localhost:9197';
const at = (seconds: number, millis = 0) => new Date(oauthNow.getTime() + seconds * 1000 + millis);
const epochSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

const codePayload: AuthCodePayload = {
  acr: 'urn:sentropic:loa:passkey-fresh',
  authTime: oauthNow,
  clientId: 'example-rp',
  codeChallenge: 'pkce-challenge',
  codeChallengeMethod: 'S256',
  createdAt: oauthNow,
  dpopJkt: null,
  expiresAt: at(60),
  nonce: null,
  redirectUri: 'http://localhost:5397/callback',
  scope: 'openid profile email',
  tenantId: null,
  userId: oauthUser.id,
};

const issue = async (input: { absoluteDeadline?: Date; idTokenTtlSeconds?: number; now: Date }) => {
  const { ports } = await createOauthPorts();
  const boundedPorts: AuthHonoPorts = {
    ...ports,
    clock: { addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000), now: () => input.now },
  };
  const tokens = await issueTokens(
    {
      absoluteDeadline: input.absoluteDeadline,
      idTokenTtlSeconds: input.idTokenTtlSeconds,
      issuer,
      ports: boundedPorts,
    },
    createOauthClient(),
    codePayload,
    oauthUser,
    null,
    `${issuer}/oauth/userinfo`
  );
  return tokens as { access_token: string; expires_in: number; id_token: string };
};

describe('Bounded absolute-expiry signer path', () => {
  it('clamps the access token and id token to one normalized absolute expiry', async () => {
    const tokens = await issue({ absoluteDeadline: at(30, 900), now: oauthNow });

    expect(decodeJwt(tokens.access_token).exp).toBe(epochSeconds(at(30)));
    expect(decodeJwt(tokens.id_token).exp).toBe(epochSeconds(at(30)));
    expect(tokens.expires_in).toBe(30);
  });

  it('normalizes the deadline down to a whole second and derives expires_in from the clock', async () => {
    const tokens = await issue({ absoluteDeadline: at(30, 999), now: at(0, 500) });

    expect(decodeJwt(tokens.access_token).exp).toBe(epochSeconds(at(30)));
    expect(tokens.expires_in).toBe(29);
  });

  it('keeps a shorter requested token ttl under bounded issuance', async () => {
    const tokens = await issue({ absoluteDeadline: at(30), idTokenTtlSeconds: 10, now: oauthNow });

    expect(decodeJwt(tokens.access_token).exp).toBe(epochSeconds(at(30)));
    expect(decodeJwt(tokens.id_token).exp).toBe(epochSeconds(at(10)));
  });

  it('refuses bounded issuance when the normalized expiry is not later than the clock', async () => {
    await expect(issue({ absoluteDeadline: at(0, 500), now: at(0, 500) })).rejects.toThrow(/deadline elapsed/u);
  });

  it('refuses bounded issuance when the remaining lifetime floors to zero', async () => {
    await expect(issue({ absoluteDeadline: at(1), now: at(0, 500) })).rejects.toThrow(/deadline elapsed/u);
  });

  it('refuses a non-finite absolute deadline instead of skipping the clamp', async () => {
    await expect(issue({ absoluteDeadline: new Date(Number.NaN), now: oauthNow })).rejects.toThrow(/not finite/u);
  });

  it('leaves ordinary issuance on the requested ttl when no bounded deadline is supplied', async () => {
    const tokens = await issue({ now: oauthNow });

    expect(decodeJwt(tokens.access_token).exp).toBe(epochSeconds(at(3600)));
    expect(decodeJwt(tokens.id_token).exp).toBe(epochSeconds(at(3600)));
    expect(tokens.expires_in).toBe(3600);
  });
});
