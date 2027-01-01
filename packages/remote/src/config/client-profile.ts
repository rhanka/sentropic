import { createHash } from 'node:crypto';
import { remoteMounts } from '../ports/remote.ts';
import { workstationClientId, type RemoteConfig } from './startup.ts';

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

const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const fields = ['clusterId', 'revision', 'expiresAt', 'oauthClientId', 'audience', 'scopes'];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The one serializer of a profile. h2a #1182 pins these exact UTF-8 bytes, including the final newline. */
export function exportClientProfile(site: RemoteConfig, client: unknown, now: number) {
  if (!Number.isFinite(now) || !object(client) || Object.keys(client).some(key => !fields.includes(key))) {
    throw new Error('Invalid Remote profile input');
  }
  const { clusterId, revision, expiresAt, oauthClientId, audience, scopes } = client;
  const url = typeof audience === 'string' && URL.parse(audience);
  if (typeof clusterId !== 'string' || !id.test(clusterId) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > now) || new Date(expiresAt).toISOString() !== expiresAt ||
      typeof oauthClientId !== 'string' || !workstationClientId.test(oauthClientId) || oauthClientId === site.oidcClientId ||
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

/** The workstation sign-in of a site: what its profile states and what a ceremony verifies. */
export interface WorkstationRegistration {
  readonly issuer: string;
  readonly clientId: string;
  readonly audience: string;
  /** The profile bytes at this moment. */
  profile(): string;
}

/**
 * Derived from the settings of the site. The profile ends with the quarter (UTC) after the current one and its
 * revision names that quarter (YYYYQ), so every replica and restart serves the same bytes within a quarter.
 */
export function workstationRegistration(site: RemoteConfig, now: () => number): WorkstationRegistration | undefined {
  const clientId = site.workstationClientId;
  if (clientId === undefined) return undefined;
  const audience = site.publicOrigin + remoteMounts.enrollment;
  return Object.freeze({
    issuer: site.oidcIssuer, clientId, audience,
    profile() {
      const at = now();
      const year = new Date(at).getUTCFullYear();
      // From 1 to 4: the quarter that follows, counted from the first quarter of this year as 0.
      const next = Math.floor(new Date(at).getUTCMonth() / 3) + 1;
      return exportClientProfile(site, {
        clusterId: site.meshId, revision: next === 4 ? (year + 1) * 10 + 1 : year * 10 + next + 1,
        expiresAt: new Date(Date.UTC(year, (next + 1) * 3)).toISOString(),
        oauthClientId: clientId, audience, scopes: ['openid'],
      }, at).bytes;
    },
  });
}
