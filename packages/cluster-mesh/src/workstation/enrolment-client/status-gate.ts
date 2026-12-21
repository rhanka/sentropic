import { randomBytes } from 'node:crypto';
import {
  ENROLMENT_WIRE_ROUTES,
  parseEnrolmentStatusOutcome,
  signEnrolmentStatusRequest,
  type EnrolmentStatusOutcome,
} from '../../node-enrolment/wire.js';
import {
  loadEnrolmentRecord,
  loadOrCreateKeyringNodeIdentity,
  nodePrivateKeyObject,
} from './enrolment-record.js';

export interface CheckEnrolmentStatusOptions {
  readonly stateRootDir: string;
  readonly clusterId?: string;
  readonly trunkUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly nowIso?: () => string;
}

/**
 * Checks the server-side enrolment status over a node-signed request and
 * parses the unsigned `EnrolmentStatusOutcome` gate fail-closed.
 */
export async function checkEnrolmentStatusGate(
  opts: CheckEnrolmentStatusOptions,
): Promise<EnrolmentStatusOutcome> {
  const record = loadEnrolmentRecord(opts.stateRootDir, opts.clusterId);
  if (!record) {
    return { status: 'unknown', serverTime: (opts.nowIso ?? (() => new Date().toISOString()))() };
  }
  const identity = loadOrCreateKeyringNodeIdentity(opts.stateRootDir);
  const endpoint = opts.trunkUrl ?? `${record.publicOrigin.replace(/^https:/, 'wss:')}/trunk/v1`;
  const signed = signEnrolmentStatusRequest(
    {
      meshId: record.meshId,
      endpoint,
      tenantId: record.tenantId,
      enrolmentRef: record.enrolmentRef,
      nodeId: record.nodeId,
      nonce: randomBytes(16).toString('base64url'),
      clientTime: (opts.nowIso ?? (() => new Date().toISOString()))(),
    },
    nodePrivateKeyObject(identity),
  );
  const res = await (opts.fetchImpl ?? globalThis.fetch)(
    `${record.publicOrigin}${ENROLMENT_WIRE_ROUTES.status}`,
    {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed),
    },
  );
  if (!res.ok) throw new Error(`enrolment-status-http-${res.status}`);
  const outcome = parseEnrolmentStatusOutcome(await res.json());
  if (!outcome) throw new Error('enrolment-status-outcome-invalid');
  return outcome;
}
