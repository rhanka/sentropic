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
  type NodeKeyIdentity,
  type StoredEnrolmentRecord,
} from './enrolment-record.js';

/** The site a ceremony talks to: the part of a verified profile the wire needs. */
export type CeremonySite = Pick<RemoteClientProfile, 'meshId' | 'tenantId' | 'publicOrigin' | 'trunkUrl'>;

/** Where the signing key comes from: the keyring of `stateRootDir`, created when absent, or a key the caller holds. */
export type CeremonyKeySource =
  | { readonly stateRootDir: string; readonly identity?: undefined }
  | { readonly identity: NodeKeyIdentity };

export interface OpenCeremonyOptions {
  readonly profile: CeremonySite;
  readonly userId: string;
  readonly accessToken?: string;
  readonly deviceName: string;
  readonly clientMeta: ClientMetaTuple;
  readonly usages?: readonly EnrolmentUsage[];
  readonly workspaceScope?: string;
  readonly approvalPagePath?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface PollCeremonyOptions {
  readonly profile: Pick<CeremonySite, 'publicOrigin'>;
  readonly ceremonyRef: string;
  readonly initialPollNonce: string;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
}

export interface RunCeremonyOptions extends OpenCeremonyOptions,
  Omit<PollCeremonyOptions, 'profile' | 'ceremonyRef' | 'initialPollNonce'> {
  readonly stateRootDir: string;
  readonly profile: RemoteClientProfile;
  readonly onApprovalReady?: (info: {
    readonly code: string;
    readonly fingerprint: string;
    readonly approvalUrl: string;
    readonly expiresAt: string;
  }) => void | Promise<void>;
  readonly nowIso?: () => string;
}

export interface RunCeremonyResult {
  readonly record: StoredEnrolmentRecord;
  readonly approvalUrl: string;
  readonly code: string;
}

function signingIdentity(source: CeremonyKeySource): NodeKeyIdentity {
  if (source.identity !== undefined) return source.identity;
  return loadOrCreateKeyringNodeIdentity(source.stateRootDir);
}

/** The site names a refusal by a short code: keep it, and nothing else of the answer. */
async function refusalOf(res: Response): Promise<string> {
  const body = await res.json().catch(() => null) as { readonly code?: unknown } | null;
  const code = body?.code;
  return `enrolment-http-${res.status}${typeof code === 'string' && /^[a-z0-9_-]{1,64}$/u.test(code) ? `:${code}` : ''}`;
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
    redirect: 'error',
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await refusalOf(res));
  }
  return res.json();
}

export async function openEnrolmentCeremony(
  opts: OpenCeremonyOptions & CeremonyKeySource,
): Promise<{ readonly open: CeremonyOpenOutcome; readonly approvalUrl: string; readonly nodeId: string; readonly fingerprint: string }> {
  const identity = signingIdentity(opts);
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
  const approvalUrl = open.approvalUrl ?? buildEnrolmentApprovalUrl(
    opts.profile.publicOrigin,
    open.ceremonyRef,
    opts.approvalPagePath,
  );
  return { open, approvalUrl, nodeId: identity.nodeId, fingerprint: identity.fingerprint };
}

export async function pollEnrolmentCeremony(
  opts: PollCeremonyOptions & CeremonyKeySource,
): Promise<CeremonyPollOutcome> {
  const identity = signingIdentity(opts);
  const privKey = nodePrivateKeyObject(identity);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const intervalMs = opts.pollIntervalMs ?? 2_000;
  const maxPolls = opts.maxPolls ?? 150;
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
    await sleep(intervalMs);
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
    hardExpiresAt: outcome.hardExpiresAt,
    refreshExpiresAt: outcome.refreshExpiresAt,
    enrolledAt: (opts.nowIso ?? (() => new Date().toISOString()))(),
  };
  saveEnrolmentRecord(opts.stateRootDir, record, opts.profile.clusterId);
  return { record, approvalUrl: opened.approvalUrl, code: opened.open.code };
}
