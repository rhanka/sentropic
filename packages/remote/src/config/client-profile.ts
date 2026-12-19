import { createHash } from 'node:crypto';
import { readRemoteConfig } from './startup.ts';

const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const fields = ['clusterId', 'revision', 'expiresAt', 'oauthClientId', 'audience', 'scopes'];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** h2a #1182 pins these exact UTF-8 bytes, including the final newline. */
export function exportClientProfile(input: unknown, now = Date.now()) {
  if (!Number.isFinite(now) || !object(input) || !object(input.site) || !object(input.client) ||
      Object.values(input.site).some(value => typeof value !== 'string') ||
      Object.keys(input.client).some(key => !fields.includes(key))) {
    throw new Error('Invalid Remote profile input');
  }
  const site = readRemoteConfig(input.site as Record<string, string>, { now });
  const { clusterId, revision, expiresAt, oauthClientId, audience, scopes } = input.client;
  const url = typeof audience === 'string' && URL.parse(audience);
  if (typeof clusterId !== 'string' || !id.test(clusterId) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > now) || new Date(expiresAt).toISOString() !== expiresAt ||
      typeof oauthClientId !== 'string' || !/^[\x21-\x7e]{1,256}$/u.test(oauthClientId) || oauthClientId === site.oidcClientId ||
      !url || typeof audience !== 'string' || /[\\?#\s]/u.test(audience) || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (url.href !== audience && url.href !== audience + '/') ||
      !Array.isArray(scopes) || !scopes.length ||
      !scopes.every(scope => typeof scope === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/u.test(scope))) {
    throw new Error('Invalid Remote client registration or profile lifetime');
  }

  // Site login uses the verified ID token subject. Never copy deployment
  // settings, credential references or the browser client into this document.
  const bytes = JSON.stringify({
    version: 1, profile: site.profile, clusterId, meshId: site.meshId, tenantId: site.tenantId,
    publicOrigin: site.publicOrigin, issuer: site.oidcIssuer, trunkUrl: site.endpoint,
    revision, expiresAt, subjectClaim: 'sub', oauthClientId, audience, scopes,
  }) + '\n';
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
