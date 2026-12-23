/**
 * Enrols this workstation on a Remote site with the node key it already has.
 *
 * The owner approves on the site with a passkey. This side only proves that it
 * holds the key: it never creates, moves, prints or rewrites one, it writes no
 * file, and it sends nothing before the owner has typed `yes`.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildEnrolmentApprovalUrl, type CeremonyPollOutcome } from '../../node-enrolment/wire.js';
import { extractRawEd25519PublicKeyBase64 } from '../shared/key-fingerprint.js';
import { openEnrolmentCeremony, pollEnrolmentCeremony } from './ceremony.js';
import type { NodeKeyIdentity } from './enrolment-record.js';
import { NODE_KEY_DIR, NODE_KEY_FILE, loadKey, readPublicNodeIdentity, resolveNodeKeyDir, type NodeKeyOptions } from './keyring.js';
import { bounded, reasonOf } from './site-request.js';

/** A mesh and its only origin. An unlisted pair is refused, so a typing error cannot send the request elsewhere. */
const SITES: Readonly<Record<string, { readonly publicOrigin: string; readonly tenantId: string }>> = {
  'remote-prod': { publicOrigin: 'https://remote.sent-tech.ca', tenantId: 'sentropic' },
  'remote-preprod': { publicOrigin: 'https://preprod.remote.sent-tech.ca', tenantId: 'sentropic' },
};

/** Life of a request on the site (WET-2.2 clause 10). */
const CEREMONY_MS = 600_000;
/** Life of a link after an approval: the default of the authority, which Remote does not change. The answer does not carry it. */
const LINK_MS = 24 * 3_600_000;
const POLL_MS = 2_000;
const POLL_ATTEMPTS = 3;

export class SiteEnrolmentError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SiteEnrolmentError';
  }
}

export interface SiteEnrolmentOptions extends NodeKeyOptions {
  readonly meshId: string;
  readonly publicOrigin: string;
  /** The key the owner expects to enrol, as `h2a remote` shows it. */
  readonly nodeId: string;
  readonly fingerprint: string;
  /** Subject of the owner at the site's issuer. Never printed, only its digest. */
  readonly userId: string;
  readonly clientVersion: string;
  readonly out: (line: string) => void;
  /** One line typed by the human, or null when nobody answers. */
  readonly ask: (question: string) => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  /** Ends the wait; ten minutes after the opening by default. */
  readonly deadline?: () => AbortSignal;
}

export type SiteEnrolmentResult =
  | { readonly status: 'enrolled'; readonly enrolmentRef: string; readonly linkUntil: string; readonly settings: Readonly<Record<string, string>> }
  | { readonly status: 'cancelled' | 'denied' | 'expired' }
  | { readonly status: 'refused'; readonly reason: string };

function siteOf(meshId: string, publicOrigin: string) {
  const site = Object.hasOwn(SITES, meshId) ? SITES[meshId] : undefined;
  if (!site || site.publicOrigin !== publicOrigin) throw new SiteEnrolmentError('site-mesh-mismatch');
  return { meshId, ...site, trunkUrl: `wss://${new URL(publicOrigin).host}/trunk/v1` };
}

/** Checks the public half only. An LH-01 key file is refused: loading it would move it. */
function expectNodeKey(opts: SiteEnrolmentOptions): string {
  if (existsSync(join(resolveNodeKeyDir(opts), NODE_KEY_DIR, NODE_KEY_FILE))) throw new SiteEnrolmentError('node-key-not-migrated');
  const key = readPublicNodeIdentity(opts);
  if (!key.ok) throw new SiteEnrolmentError(`node-key-${key.reason}`);
  if (key.nodeId !== opts.nodeId) throw new SiteEnrolmentError('node-id-differs');
  if (key.fingerprint !== opts.fingerprint) throw new SiteEnrolmentError('fingerprint-differs');
  return key.keyId;
}

function loadNodeIdentity(keyId: string, opts: SiteEnrolmentOptions): NodeKeyIdentity {
  const key = loadKey(keyId, opts);
  if (key.state !== 'present') throw new SiteEnrolmentError(`node-key-${key.state}`);
  const { publicKeyPem, privateKeyPem, createdAt } = key;
  return { nodeId: opts.nodeId, keyId, fingerprint: keyId, publicKeyPem, privateKeyPem, createdAt,
    publicKeyBase64: extractRawEd25519PublicKeyBase64(publicKeyPem) };
}

export async function enrolOnSite(opts: SiteEnrolmentOptions): Promise<SiteEnrolmentResult> {
  const site = siteOf(opts.meshId, opts.publicOrigin);
  const keyId = expectNodeKey(opts);
  if (!/^[\x21-\x7e]{1,128}$/u.test(opts.userId)) throw new SiteEnrolmentError('subject-invalid');
  for (const line of [
    'Enrol this workstation on a Remote site.',
    `  Site         ${site.publicOrigin}`,
    `  Mesh         ${site.meshId}`,
    `  Tenant       ${site.tenantId}`,
    `  Node         ${opts.nodeId}`,
    `  Fingerprint  ${opts.fingerprint}`,
    `  Owner        sha256:${createHash('sha256').update(opts.userId).digest('hex').slice(0, 10)}`,
    '  Permissions  see and control the sessions you choose to share',
    'Nothing has been sent yet.',
  ]) opts.out(line);
  if ((await opts.ask('Type yes to send the request: '))?.trim() !== 'yes') return { status: 'cancelled' };

  const identity = loadNodeIdentity(keyId, opts);
  const network = opts.fetchImpl ?? globalThis.fetch;
  const deadline = opts.deadline?.() ?? AbortSignal.timeout(CEREMONY_MS);
  let outcome: CeremonyPollOutcome;
  try {
    const { open, approvalUrl } = await openEnrolmentCeremony({
      identity, profile: site, userId: opts.userId, deviceName: `h2a-${opts.fingerprint}`,
      clientMeta: { clientVersion: opts.clientVersion, platform: process.platform, arch: process.arch },
      fetchImpl: bounded(network, deadline, 1),
    });
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(open.ceremonyRef) || !/^[A-Z2-7]{10}$/u.test(open.code) ||
        approvalUrl !== buildEnrolmentApprovalUrl(site.publicOrigin, open.ceremonyRef)) {
      return { status: 'refused', reason: 'ceremony-challenge-invalid' };
    }
    for (const line of ['', `  Open         ${approvalUrl}`, `  Code         ${open.code}`, `  Fingerprint  ${opts.fingerprint}`,
      `  Valid until  ${open.expiresAt}`, 'Compare the site and the fingerprint, then approve with your passkey. Waiting...']) opts.out(line);
    outcome = await pollEnrolmentCeremony({
      identity, profile: site, ceremonyRef: open.ceremonyRef, initialPollNonce: open.pollNonce,
      pollIntervalMs: POLL_MS, maxPolls: CEREMONY_MS / POLL_MS + 1,
      fetchImpl: bounded(network, deadline, POLL_ATTEMPTS), sleepImpl: opts.sleepImpl,
    });
  } catch (error) {
    return deadline.aborted ? { status: 'expired' } : { status: 'refused', reason: reasonOf(error) };
  }
  if (outcome.status === 'denied' || outcome.status === 'expired') return { status: outcome.status };
  if (outcome.status !== 'enrolled') return { status: 'refused', reason: 'ceremony-unknown' };
  // The reference is pasted in a shell: accept the form the site mints and nothing else.
  if (!/^er_[A-Za-z0-9_-]{1,125}$/u.test(outcome.enrolmentRef ?? '')) return { status: 'refused', reason: 'ceremony-reference-invalid' };
  const enrolmentRef = outcome.enrolmentRef!;
  return { status: 'enrolled', enrolmentRef, linkUntil: new Date(Date.now() + LINK_MS).toISOString(), settings: {
    H2A_REMOTE_ENDPOINT: site.trunkUrl,
    H2A_REMOTE_MESH_ID: site.meshId,
    H2A_REMOTE_TENANT_ID: site.tenantId,
    H2A_REMOTE_ENROLMENT_REF: enrolmentRef,
  } };
}
