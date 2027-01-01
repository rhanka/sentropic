import { createHash } from 'node:crypto';
import { readRemoteConfig, type RemoteConfig } from './startup.ts';

export const clientProfilePath = '/enrolment/v1/profile';
export const siteConnectionPath = '/api/v1/enrollment/site-connection';

/** Non-secret site values a workstation needs to connect (PATH §2.3 step 2). */
export interface SiteConnection {
  readonly endpoint: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef?: string;
}

export function siteConnection(values: SiteConnection): SiteConnection {
  return Object.freeze({
    endpoint: values.endpoint,
    meshId: values.meshId,
    tenantId: values.tenantId,
    ...(values.enrolmentRef === undefined ? {} : { enrolmentRef: values.enrolmentRef }),
  });
}
const maxProfileBytes = 16 * 1024;
const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const fields = ['clusterId', 'revision', 'expiresAt', 'oauthClientId', 'audience', 'scopes'];

export interface VerifiedClientProfile {
  readonly bytes: string;
  readonly sha256: string;
  readonly clusterId: string;
  readonly command: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function enrollmentCommand(
  publicOrigin: string,
  profile: RemoteConfig['profile'],
  clusterId: string,
  sha256: string,
): string {
  const preprod = profile === 'qualification' ? ` --preprod ${clusterId}` : '';
  return `cluster-mesh cluster enroll${preprod} --profile ${publicOrigin}${clientProfilePath} --sha256 ${sha256}`;
}

export function verifyClientProfileBytes(
  bytes: string,
  expected: Pick<RemoteConfig, 'profile' | 'meshId' | 'tenantId' | 'publicOrigin' | 'oidcIssuer' | 'oidcClientId' | 'endpoint'>,
): VerifiedClientProfile {
  if (!bytes || Buffer.byteLength(bytes, 'utf8') > maxProfileBytes) {
    throw new Error('Invalid Remote profile size');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    throw new Error('Invalid Remote profile input');
  }
  if (!object(parsed) || parsed.version !== 1 || parsed.profile !== expected.profile ||
      parsed.meshId !== expected.meshId || parsed.tenantId !== expected.tenantId ||
      parsed.publicOrigin !== expected.publicOrigin || parsed.issuer !== expected.oidcIssuer ||
      parsed.trunkUrl !== expected.endpoint || parsed.subjectClaim !== 'sub' ||
      typeof parsed.clusterId !== 'string' || !id.test(parsed.clusterId) ||
      typeof parsed.oauthClientId !== 'string' || !/^[\x21-\x7e]{1,256}$/u.test(parsed.oauthClientId) ||
      parsed.oauthClientId === expected.oidcClientId) {
    throw new Error('Remote profile does not match site configuration');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return Object.freeze({
    bytes,
    sha256,
    clusterId: parsed.clusterId,
    command: enrollmentCommand(expected.publicOrigin, expected.profile, parsed.clusterId, sha256),
  });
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
