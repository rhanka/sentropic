import { lstatSync } from 'node:fs';
import { parseRefreshChallengeRequest } from '../../../../../node-enrolment/wire.js';
import { resolveEnrolmentRecordPath } from '../../../../enrolment-client/enrolment-record.js';
import { privateJson } from '../../../remote-setting.js';
import { LocalRefusal } from '../../../server.js';

/** The current interactive enrolment is independent of the automatic start switch. */
export function readActiveRemoteEnrolment(configDir: string) {
  const path = resolveEnrolmentRecordPath(configDir);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const record = privateJson(path);
  const { version, clusterId, publicOrigin, hardExpiresAt, enrolledAt, fingerprint, meshId, tenantId, enrolmentRef, nodeId } = record;
  const origin = typeof publicOrigin === 'string' && URL.canParse(publicOrigin) ? new URL(publicOrigin) : null;
  const binding = origin && parseRefreshChallengeRequest({
    meshId, tenantId, enrolmentRef, nodeId, endpoint: `wss://${origin.host}/trunk/v1`,
  });
  if (version !== 1 || typeof clusterId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(clusterId) ||
      !origin || origin.protocol !== 'https:' || origin.origin !== publicOrigin || !binding ||
      typeof fingerprint !== 'string' || typeof hardExpiresAt !== 'string' || !Number.isFinite(Date.parse(hardExpiresAt)) ||
      typeof enrolledAt !== 'string' || !Number.isFinite(Date.parse(enrolledAt))) {
    throw new LocalRefusal('remote-pairing-invalid');
  }
  return { ...binding, version, clusterId, publicOrigin, hardExpiresAt, enrolledAt, fingerprint };
}
