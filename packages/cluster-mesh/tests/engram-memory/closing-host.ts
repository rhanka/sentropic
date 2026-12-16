// MEM-C1 acceptance host: the production memory service over a real durable
// kernel (SQLite in every lane, PostgreSQL where CM_PG_URL provisions it), the
// cold-installed Engram 0.29.2 entries and the row-20 mandate verifier. Closing
// a service closes its kernels, so opening another one on the same storage is
// the restart the acceptance asks for.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deriveSessionFrontIdempotencyKey, type RawSessionEventEnvelope } from '@sentropic/engram/session-front-contracts';
import type { EngramMemoryDefinitionOptions } from '../../src/integrations/mcp/memory.js';
import { createModuleRegistry } from '../../src/modules/registry.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';
import {
  createInMemoryH2AMandateTrustRoot, type H2AMandateAuthority, type H2AMandateRevocation, type VerifiedH2AMandateV1,
} from '../../src/runtime/h2a-mandate-verifier.js';
import type { H2ANhiTrustBundleV1 } from '../../src/nhi.js';
import { createMemoryService, type MemoryService, type MemoryServiceSessionDb } from '../../src/compose/memory.js';
import type { MemoryAccessAuditEvent } from '../../src/memory/access-port.js';
import { NOW } from './mcp-dependencies.js';

interface MandateVector {
  readonly trustDomain: string;
  readonly bundles: readonly H2ANhiTrustBundleV1[];
  readonly authorities: readonly H2AMandateAuthority[];
  readonly revocations: readonly H2AMandateRevocation[];
}
const VECTOR = JSON.parse(
  readFileSync(new URL('../fixtures/h2a-mandate.vector.json', import.meta.url), 'utf8'),
) as MandateVector;
export const trustRoot = createInMemoryH2AMandateTrustRoot(VECTOR);

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
export const digest = (data: string): `sha256:${string}` => `sha256:${sha256(data)}`;
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const signingKey = (instance: string) => createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX,
    createHash('sha256').update(`sentropic V-mandate test seed/${instance}`, 'utf8').digest()]),
  format: 'der', type: 'pkcs8',
});

export const TENANT = 'tenant-a';
export const WORKSPACE = 'workspace-memory';

/** A signed mandate of the vector's principal for one worker instance and one workspace. */
export const mandateFor = (input: {
  readonly name: string; readonly rights: readonly string[]; readonly instance?: string; readonly scope?: string;
}) => {
  const scope = input.scope ?? WORKSPACE;
  const envelope: Record<string, unknown> = {
    protocol: 'sentropic.h2a', version: '0.1', id: `envelope:${input.name}`, type: 'event',
    actor: { instance: 'vector:principal', role: 'PRINCIPAL', scope }, artifactKind: 'MANDATE',
    createdAt: '2026-10-01T00:00:00.000Z',
    body: { kind: 'MANDATE', id: `mandate:${input.name}`, instance: input.instance ?? 'vector:worker', role: 'AGENTS',
      scope, rights: input.rights, expiresAt: '2099-01-01T00:00:00.000Z' },
  };
  const view = canonicalizeMemoryJcs(envelope);
  const signatures = [{ by: 'vector:principal', alg: 'ed25519',
    value: sign(null, Buffer.from(view, 'utf8'), signingKey('vector:principal')).toString('base64') }];
  const carrier = { wireEnvelope: { ...envelope, signatures }, envelopeDigest: digest(view) };
  const body = envelope.body as { id: string; instance: string; role: 'AGENTS'; expiresAt: string };
  const mandateRef: VerifiedH2AMandateV1 = { mandateId: body.id, instance: body.instance, role: body.role, scope,
    rights: input.rights, expiresAt: body.expiresAt, envelopeDigest: carrier.envelopeDigest, signatures };
  return { carrier, mandateRef, header: Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url') };
};

export const OWNER = mandateFor({ name: 'owner', instance: 'vector:owner', rights: ['memory:lifecycle'] });
export const AGENT = mandateFor({ name: 'agent', rights: ['memory:read', 'memory:capture'] });
export const ASSIGNED = mandateFor({ name: 'assigned', rights: ['memory:capture', 'memory:context:assemble'] });
export const OTHER_AGENT = mandateFor({ name: 'other-agent', instance: 'vector:other', rights: ['memory:capture'] });
export const FOREIGN = mandateFor({ name: 'foreign', scope: 'workspace-foreign', rights: ['memory:capture', 'memory:lifecycle'] });

export const session = (name: string) => ({
  sessionPseudoId: `sess_pseudo:${sha256(`session/${name}`).slice(0, 32)}`,
  derivedWorktreeId: `wt:${sha256('worktree/demo')}`,
});

/** One speech turn of a session, as a CLI hook would deliver it. */
export const sessionEvent = (input: {
  readonly session: string; readonly ordinal?: number; readonly text?: string; readonly entryId?: string;
  readonly mandateRef?: VerifiedH2AMandateV1 | null; readonly workspaceId?: string; readonly deliveryPath?: 'push-hook' | 'poll-scan';
}): RawSessionEventEnvelope => {
  const ordinal = input.ordinal ?? 1;
  const text = input.text ?? `turn ${ordinal} of ${input.session}`;
  const entryId = input.entryId ?? `entry-${ordinal}`;
  return {
    schemaVersion: 'engram.session-event/v1',
    idempotencyKey: deriveSessionFrontIdempotencyKey({ sourceKind: 'session-entry', sourceId: `${input.session}/${entryId}` }),
    tenantId: TENANT, workspaceId: input.workspaceId ?? WORKSPACE, ...session(input.session),
    cloneId: 'clone-demo', actorPseudoId: 'actor_pseudo:0a1b2c3d', mandateRef: input.mandateRef ?? null,
    purposeRef: 'memory.capture.session/v1', retention: { derivative_rule: 'retain' }, occurredAt: NOW,
    payload: { kind: 'speech_turn', speakerRole: 'assistant', hostId: 'codex', deliveryPath: input.deliveryPath ?? 'push-hook',
      sessionCitation: { sessionId: input.session, entryId, ordinal, contentDigest: digest(text) },
      boundedTurnText: text, triggerTurnSweep: false },
    authorization: { credential: 'credential-tenant-a' }, deadlineAt: '2026-10-29T18:00:30.000Z',
  } as unknown as RawSessionEventEnvelope;
};

export interface ClosingService {
  readonly service: MemoryService;
  readonly audit: MemoryAccessAuditEvent[];
  readonly post: (body: unknown, mandate?: { readonly header: string }) => Promise<{ status: number; body: any }>;
  readonly health: () => Promise<{ status: number; body: any }>;
}

export const openClosingService = async (input: {
  readonly sessionDb: MemoryServiceSessionDb; readonly governed?: EngramMemoryDefinitionOptions;
  readonly modules?: ReturnType<typeof createModuleRegistry>;
}): Promise<ClosingService> => {
  const audit: MemoryAccessAuditEvent[] = [];
  const service = await createMemoryService({
    modules: input.modules ?? createModuleRegistry(), sessionDb: input.sessionDb, trustRoot,
    storeId: 'store-closing', fenceId: 'fence-closing', tenantId: TENANT, workspaceId: WORKSPACE, scopeRef: `scope-${TENANT}`,
    mode: 'embedded-local', remote: { probe: async () => undefined }, drainUnit: async () => undefined,
    audit: (event) => { audit.push(event); }, clock: () => NOW,
    ...(input.governed === undefined ? {} : { governed: input.governed }),
  });
  const router = service.module.createRouter({ context: {} as never, receipts: {} as never });
  const read = async (response: Response) => ({ status: response.status, body: await response.json() });
  return { service, audit,
    post: async (body, mandate = AGENT) => read(await router.request('/v1/session-front/ingest', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentropic-h2a-mandate': mandate.header }, body: JSON.stringify(body) })),
    health: async () => read(await router.request('/v1/health')),
  };
};
