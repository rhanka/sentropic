import {
  ENROLMENT_WIRE_ROUTES,
  buildEnrolmentApprovalUrl,
  parseCeremonyOpenOutcome,
  parseCeremonyPollOutcome,
  signCeremonyOpenRequest,
  signCeremonyPollRequest,
  type CeremonyOpenOutcome,
  type CeremonyPollOutcome,
  type ClientMetaTuple,
  type EnrolmentUsage,
} from '../../node-enrolment/wire.js';
import type { RemoteClientProfile } from '../profile/schema.js';
import {
  loadOrCreateKeyringNodeIdentity,
  nodePrivateKeyObject,
  saveEnrolmentRecord,
  type StoredEnrolmentRecord,
} from './enrolment-record.js';

export interface RunCeremonyOptions {
  readonly stateRootDir: string;
  readonly profile: RemoteClientProfile;
  readonly userId: string;
  readonly accessToken: string;
  readonly activeRecord?: boolean;
  readonly deviceName: string;
  readonly clientMeta: ClientMetaTuple;
  readonly usages?: readonly EnrolmentUsage[];
  readonly workspaceScope?: string;
  readonly approvalPagePath?: string;
  readonly onApprovalReady?: (info: {
    readonly code: string;
    readonly fingerprint: string;
    readonly approvalUrl: string;
    readonly expiresAt: string;
  }) => void | Promise<void>;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly nowIso?: () => string;
}

export interface RunCeremonyResult {
  readonly record: StoredEnrolmentRecord;
  readonly approvalUrl: string;
  readonly code: string;
}

const MAX_ERROR_BODY_BYTES = 4096;
const ENROLMENT_HTTP_ERROR_CODES = new Set(['issuer-unavailable', 'workstation-sign-in-refused']);

async function readErrorCode(res: Response): Promise<string | undefined> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_ERROR_BODY_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    const code = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).code
      : undefined;
    return typeof code === 'string' && ENROLMENT_HTTP_ERROR_CODES.has(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

async function postJson(
  url: string,
  body: unknown,
  accessToken: string | undefined,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const code = await readErrorCode(res);
    throw new Error(code ? `enrolment-http-${res.status}:${code}` : `enrolment-http-${res.status}`);
  }
  return res.json();
}

export async function openEnrolmentCeremony(
  opts: RunCeremonyOptions,
): Promise<{ readonly open: CeremonyOpenOutcome; readonly approvalUrl: string; readonly nodeId: string; readonly fingerprint: string }> {
  const identity = loadOrCreateKeyringNodeIdentity(opts.stateRootDir);
  const signedOpen = signCeremonyOpenRequest(
    {
      meshId: opts.profile.meshId,
      endpoint: opts.profile.trunkUrl,
      tenantId: opts.profile.tenantId,
      userId: opts.userId,
      nodeId: identity.nodeId,
      publicKey: identity.publicKeyBase64,
      deviceName: opts.deviceName,
      clientMeta: opts.clientMeta,
      usages: opts.usages ?? ['sessions.observe', 'sessions.operate'],
      workspaceScope: opts.workspaceScope ?? 'personal',
    },
    nodePrivateKeyObject(identity),
  );
  const raw = await postJson(
    `${opts.profile.publicOrigin}${ENROLMENT_WIRE_ROUTES.ceremonyOpen}`,
    signedOpen,
    opts.accessToken,
    opts.fetchImpl ?? globalThis.fetch,
  );
  const open = parseCeremonyOpenOutcome(raw);
  if (!open) throw new Error('ceremony-open-outcome-invalid');
  if (open.fingerprint !== identity.fingerprint) throw new Error('ceremony-fingerprint-mismatch');
  const approvalUrl = buildEnrolmentApprovalUrl(
    opts.profile.publicOrigin,
    open.ceremonyRef,
    opts.approvalPagePath,
  );
  if (open.approvalUrl !== undefined && open.approvalUrl !== approvalUrl) {
    throw new Error('ceremony-approval-origin');
  }
  return { open, approvalUrl, nodeId: identity.nodeId, fingerprint: identity.fingerprint };
}

export async function pollEnrolmentCeremony(
  opts: RunCeremonyOptions & { readonly ceremonyRef: string; readonly initialPollNonce: string; readonly expiresAt?: string },
): Promise<CeremonyPollOutcome> {
  const identity = loadOrCreateKeyringNodeIdentity(opts.stateRootDir);
  const privKey = nodePrivateKeyObject(identity);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const intervalMs = opts.pollIntervalMs ?? 2_000;
  const maxPolls = opts.maxPolls ?? 300;
  const now = () => opts.nowIso ? Date.parse(opts.nowIso()) : Date.now();
  let pollNonce = opts.initialPollNonce;

  for (let i = 0; i < maxPolls; i += 1) {
    const req = signCeremonyPollRequest({ ceremonyRef: opts.ceremonyRef, pollNonce }, privKey);
    const raw = await postJson(
      `${opts.profile.publicOrigin}${ENROLMENT_WIRE_ROUTES.ceremonyPoll}`,
      req,
      undefined,
      fetchImpl,
    );
    const outcome = parseCeremonyPollOutcome(raw);
    if (!outcome) throw new Error('ceremony-poll-outcome-invalid');
    if (outcome.status !== 'pending') return outcome;
    if (outcome.pollNonce) pollNonce = outcome.pollNonce;
    const remaining = opts.expiresAt ? Date.parse(opts.expiresAt) - now() : intervalMs;
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  }
  return { status: 'expired' };
}

export async function runEnrolmentCeremony(opts: RunCeremonyOptions): Promise<RunCeremonyResult> {
  const opened = await openEnrolmentCeremony(opts);
  await opts.onApprovalReady?.({
    code: opened.open.code,
    fingerprint: opened.fingerprint,
    approvalUrl: opened.approvalUrl,
    expiresAt: opened.open.expiresAt,
  });
  const outcome = await pollEnrolmentCeremony({
    ...opts,
    ceremonyRef: opened.open.ceremonyRef,
    initialPollNonce: opened.open.pollNonce,
    expiresAt: opened.open.expiresAt,
  });
  if (outcome.status !== 'enrolled' || !outcome.enrolmentRef || !outcome.hardExpiresAt || !outcome.refreshExpiresAt) {
    throw new Error(`ceremony-not-enrolled:${outcome.status}`);
  }
  const record: StoredEnrolmentRecord = {
    version: 1,
    clusterId: opts.profile.clusterId,
    meshId: opts.profile.meshId,
    tenantId: opts.profile.tenantId,
    publicOrigin: opts.profile.publicOrigin,
    nodeId: opened.nodeId,
    enrolmentRef: outcome.enrolmentRef,
    fingerprint: opened.fingerprint,
    clientVersion: opts.clientMeta.clientVersion,
    hardExpiresAt: outcome.hardExpiresAt,
    refreshExpiresAt: outcome.refreshExpiresAt,
    enrolledAt: (opts.nowIso ?? (() => new Date().toISOString()))(),
  };
  saveEnrolmentRecord(opts.stateRootDir, record, opts.activeRecord ? null : opts.profile.clusterId);
  return { record, approvalUrl: opened.approvalUrl, code: opened.open.code };
}
