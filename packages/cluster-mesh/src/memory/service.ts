// MEM-C1: the memory service of one workspace, below its HTTP exposure. Every
// session event takes the same road: the mandate is verified, the envelope is
// validated and held to the verified scope and mandate, the session-db commits
// the caller and the cited turn, and only then does the session front record.
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import { createWorkspaceEnrollment, type WorkspaceEnrollment } from '../engram-memory/enrollment.js';
import {
  citedSessionTurn, createSessionFrontProvider, type SessionFrontProvider, type VerifiedSessionCaller,
} from '../engram-memory/session-front.js';
import type { RawSessionEventEnvelope, RawSessionEventReceipt } from '@sentropic/engram/session-front-contracts';
import type { EngramMemoryBuiltin, EngramMemoryDefinitionOptions, EngramMemorySessionBindingActivation } from '../integrations/mcp/memory.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import {
  verifyH2AMandateCarrier, type H2AMandateTrustRootPort, type H2AMandateVerification, type VerifiedH2AMandateV1,
} from '../runtime/h2a-mandate-verifier.js';
import type { MemoryServiceSessionDb } from '../session-db/open.js';
import { StorageIdempotencyConflictError } from '../storage/errors.js';
import {
  ClusterMeshMemoryDegradedError, createKernelMemoryStore, createKernelSessionDb, createMemoryAccessPort, createSessionCallerDirectory,
  entryMatchesCitation, MemoryAccessInputError, MemoryAccessUnauthorizedError, MemoryStoreTransientError, SessionCallerMismatchError,
  type MemoryAccessAuthorityRequest, type MemoryAccessPort, type MemoryAccessPortOptions, type SessionCallerDirectory,
} from './access-port.js';
import {
  buildSessionContextBinding, mcpMandateVerificationState, readSessionCallerFromMcpMeta, type SessionMandateHeaderV1,
} from './session-binding.js';
import { createHash } from 'node:crypto';

/** The workspace has not opted in: nothing was recorded. */
export class MemoryJournalDisabledError extends Error {
  readonly code = 'memory_journal_disabled' as const;
  readonly retriable = false;
  constructor() {
    super('the session journal is not enabled for this workspace');
    this.name = 'MemoryJournalDisabledError';
  }
}

/** The session front refused the event for good: a reused key or a missed deadline. */
export class MemoryJournalConflictError extends Error {
  readonly code = 'memory_journal_conflict' as const;
  readonly retriable = false;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryJournalConflictError';
  }
}

export interface MemoryJournalDelivery {
  /** Deliver one session event to the enrolled journal, or throw its typed refusal. */
  deliver(envelope: unknown, authority: MemoryAccessAuthorityRequest): Promise<RawSessionEventReceipt>;
}

export interface MemoryServiceOptions extends Pick<MemoryAccessPortOptions,
  'mode' | 'remote' | 'trustRoot' | 'storeId' | 'fenceId' | 'tenantId' | 'workspaceId' | 'clock' | 'probeBudgetMs' | 'drainLeaseMs' | 'audit' | 'drainUnit'> {
  readonly modules: ClusterMeshModules;
  readonly sessionDb: MemoryServiceSessionDb;
  /** The neutral scope reference session entries are noted under. */
  readonly scopeRef: string;
  /** The host's governed memory definition; it must live on the session-db substrate. */
  readonly governed?: EngramMemoryDefinitionOptions;
  /** The principal a verified mandate speaks for; its instance by default. */
  readonly principalOf?: (mandate: VerifiedH2AMandateV1) => string;
}

export interface ResolvedMemorySession {
  readonly binding: NonNullable<ReturnType<typeof buildSessionContextBinding>>;
  readonly enrollment: { readonly enrolled: boolean; readonly workspace_id: string };
}

export interface MemoryServiceCore {
  readonly port: MemoryAccessPort;
  readonly enrollment: WorkspaceEnrollment;
  readonly callers: SessionCallerDirectory;
  readonly sessionFront: SessionFrontProvider;
  readonly journal: MemoryJournalDelivery;
  /** Ordinary recording through the published front, without journal capture. */
  recordSessionEvent(envelope: unknown, authority: MemoryAccessAuthorityRequest):
    ReturnType<ReturnType<SessionFrontProvider['ordinaryFor']>['recordSessionEvent']>;
  /** Bind the session a verified principal presents on a memory tool call; null when it may not. */
  resolveSession(input: { readonly principalRef: string; readonly meta: unknown; readonly header?: SessionMandateHeaderV1 }):
    Promise<ResolvedMemorySession | null>;
  /** The governed memory tools, and the hop activation that reads this service's callers. */
  readonly governed?: EngramMemoryBuiltin;
  readonly sessionBinding?: EngramMemorySessionBindingActivation;
  close(): Promise<void>;
}

const sha256Digest = (data: string): string => `sha256:${createHash('sha256').update(data, 'utf8').digest('hex')}`;

const degradable = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof MemoryStoreTransientError) throw new ClusterMeshMemoryDegradedError(error.message);
    throw error;
  }
};

/** One database for both modules, checked on the very driver and schema the host wired. */
const requireSharedSubstrate = (options: MemoryServiceOptions, governed: EngramMemoryDefinitionOptions): void => {
  const { substrate } = options.sessionDb;
  if (substrate === undefined || substrate.driver !== governed.storage.driver || substrate.schemaName !== governed.storage.schemaName) {
    throw new Error('the governed memory store and the session-db must live on the same storage substrate');
  }
  const { scope } = governed.scopeBinding;
  if (scope.tenantId !== options.tenantId || scope.workspaceId !== options.workspaceId || governed.scopeRef !== options.scopeRef) {
    throw new Error('the governed memory store is bound to another scope than the memory service');
  }
};

export const composeMemoryService = async (options: MemoryServiceOptions): Promise<MemoryServiceCore> => {
  const { sessionDb, trustRoot, tenantId, workspaceId, governed: definition } = options;
  const scope = { tenantId, workspaceId };
  if (sessionDb.scope.tenantId !== tenantId || sessionDb.scope.workspaceId !== workspaceId) {
    throw new Error('the session-db is bound to another scope than the memory service');
  }
  if (definition !== undefined) requireSharedSubstrate(options, definition);
  const clock = options.clock ?? (() => new Date().toISOString());
  const { kernel } = sessionDb;
  const turns = createKernelSessionDb(kernel);
  const enrollment = createWorkspaceEnrollment({ kernel, scope, trustRoot, clock });
  const callers = createSessionCallerDirectory({ kernel, scopeRef: options.scopeRef, now: () => new Date(clock()) });
  const port = createMemoryAccessPort({
    mode: options.mode, remote: options.remote, trustRoot, storeId: options.storeId, fenceId: options.fenceId, tenantId, workspaceId,
    audit: options.audit, drainUnit: options.drainUnit, clock, probeBudgetMs: options.probeBudgetMs, drainLeaseMs: options.drainLeaseMs,
    store: createKernelMemoryStore({ kernel, outbox: sessionDb.outbox, storeId: options.storeId, fenceId: options.fenceId }),
    outbox: sessionDb.outbox, sessionDb: turns,
  });
  const sessionFront = await createSessionFrontProvider({
    modules: options.modules, kernel, scope, clock,
    isEnrolled: async () => (await enrollment.status()).enrolled,
    readySlices: () => {
      const { state, userVisibleBanner } = port.status();
      return state === 'healthy' || userVisibleBanner === null ? { readySlices: [], syncState: 'synced' }
        : { readySlices: [], syncState: 'queued-degraded', degradedBanner: userVisibleBanner };
    },
  });

  const admit = async (input: unknown, authority: MemoryAccessAuthorityRequest) => {
    const verification = await verifyH2AMandateCarrier(authority?.carrier, trustRoot, { now: clock() });
    if (!verification.ok) throw new MemoryAccessUnauthorizedError(`mandate verification refused: ${verification.code} (${verification.reason})`);
    const { mandate } = verification;
    if (mandate.scope !== workspaceId || !mandate.rights.includes('memory:capture')) {
      throw new MemoryAccessUnauthorizedError('a session event requires memory:capture on its workspace');
    }
    const valid = sessionFront.validate(input);
    if (!valid.ok) throw new MemoryAccessInputError(valid.error.message);
    const envelope = valid.value;
    if (envelope.tenantId !== tenantId || envelope.workspaceId !== workspaceId) {
      throw new MemoryAccessUnauthorizedError('the session event names another scope');
    }
    if (envelope.mandateRef !== null && canonicalizeMemoryJcs(envelope.mandateRef) !== canonicalizeMemoryJcs(mandate)) {
      throw new MemoryAccessUnauthorizedError('the session event names a mandate the call does not carry');
    }
    const caller: VerifiedSessionCaller = { tenantId, workspaceId, mandate,
      session: { sessionPseudoId: envelope.sessionPseudoId, derivedWorktreeId: envelope.derivedWorktreeId } };
    return { envelope, verification, caller };
  };

  /** A cited turn must be the sealed one. It is sealed here when the event
   * carries the very text its digest names; a withheld or truncated text seals
   * nothing, so the full turn can still be ingested later. */
  const sealCitedTurn = async (envelope: RawSessionEventEnvelope): Promise<void> => {
    const citation = citedSessionTurn(envelope);
    if (citation === undefined) return;
    const text = envelope.payload.kind === 'speech_turn' ? envelope.payload.boundedTurnText : undefined;
    const read = () => turns.readEntry(citation.sessionId, citation.entryId);
    let sealed = await read();
    if (sealed === null) {
      if (text === undefined || sha256Digest(text) !== citation.contentDigest) return;
      try {
        await turns.writeEntry({ ...citation, transcriptUtf8: text });
      } catch (error) {
        if (!(error instanceof StorageIdempotencyConflictError)) throw error; // a concurrent seal won: compare with it
      }
      sealed = await read();
    }
    if (!entryMatchesCitation(sealed, citation, undefined)) {
      throw new MemoryAccessInputError('the session event cites a turn that is sealed differently');
    }
  };
  const commitSessionFirst = async (envelope: RawSessionEventEnvelope, caller: VerifiedSessionCaller): Promise<void> => {
    await callers.note(caller.session, options.principalOf?.(caller.mandate) ?? caller.mandate.instance);
    await sealCitedTurn(envelope);
  };
  const bindingOf = (envelope: RawSessionEventEnvelope, verification: H2AMandateVerification) =>
    buildSessionContextBinding({ call: { transport: 'journal', envelope }, identity: scope, mandateVerification: { state: 'verified', verification } });

  const deliver: MemoryJournalDelivery['deliver'] = (input, authority) => degradable(async () => {
    const { envelope, verification, caller } = await admit(input, authority);
    if (!(await enrollment.status()).enrolled) throw new MemoryJournalDisabledError();
    await commitSessionFirst(envelope, caller);
    const binding = bindingOf(envelope, verification);
    const { recorded } = await sessionFront.journalFor(caller).noteSessionEvent(envelope, binding === undefined ? {} : { binding });
    if (recorded.ok) return recorded.value;
    const { code, message, retryable } = recorded.error;
    if (retryable) throw new ClusterMeshMemoryDegradedError(message);
    if (code === 'INVALID_SCHEMA') throw new MemoryAccessInputError(message);
    if (code === 'UNAUTHORIZED') throw new MemoryAccessUnauthorizedError(message);
    if (code === 'CAPABILITY_UNAVAILABLE') throw new MemoryJournalDisabledError();
    throw new MemoryJournalConflictError(message);
  });

  // The MCP integration imports its optional peers at module scope: it is
  // loaded only for a host that composes the governed tools.
  const tools = definition === undefined ? undefined : await import('../integrations/mcp/memory.js');
  const builtin = definition === undefined ? undefined : tools?.createEngramMemoryBuiltin({ modules: options.modules, definition });

  return Object.freeze({
    port, enrollment, callers, sessionFront, journal: Object.freeze({ deliver }),
    recordSessionEvent: (input: unknown, authority: MemoryAccessAuthorityRequest) => degradable(async () => {
      const { envelope, caller } = await admit(input, authority);
      await commitSessionFirst(envelope, caller);
      return sessionFront.ordinaryFor(caller).recordSessionEvent(envelope);
    }),
    resolveSession: (input: { readonly principalRef: string; readonly meta: unknown; readonly header?: SessionMandateHeaderV1 }) => degradable(async () => {
      const session = readSessionCallerFromMcpMeta(input.meta);
      if (session === undefined || typeof input.principalRef !== 'string' || input.principalRef.trim().length === 0) return null;
      const binding = buildSessionContextBinding({ call: { transport: 'mcp', meta: input.meta, toolArguments: undefined }, identity: scope,
        mandateVerification: await mcpMandateVerificationState({ meta: input.meta, header: input.header, trustRoot, now: clock() }) });
      if (binding === undefined) return null;
      try {
        await callers.note(session, input.principalRef);
      } catch (error) {
        if (error instanceof SessionCallerMismatchError) return null;
        throw error;
      }
      return { binding, enrollment: { enrolled: (await enrollment.status()).enrolled, workspace_id: workspaceId } };
    }),
    ...(tools === undefined || builtin === undefined ? {} : { governed: builtin,
      sessionBinding: tools.createEngramMemorySessionBindingActivation({ sessionEntries: callers, mandateTrustRoot: trustRoot }) }),
    close: async () => {
      try { await builtin?.runtime()?.close(); } finally { await sessionDb.close(); }
    },
  });
};
