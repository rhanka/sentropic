// MEM-C1: the memory service of one workspace, below its HTTP exposure. Every
// session event takes the same road: the mandate is verified, the envelope is
// validated and held to the verified scope and mandate, the session-db commits
// the caller, and then the session front records the event and the turn it
// cites in one transaction.
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import { createWorkspaceEnrollment, type WorkspaceEnrollment } from '../engram-memory/enrollment.js';
import {
  citedSessionTurn, createSessionFrontProvider, type SessionFrontProvider, type VerifiedSessionCaller,
} from '../engram-memory/session-front.js';
import type { RawSessionEventEnvelope, RawSessionEventReceipt } from '@sentropic/engram/session-front-contracts';
import type {
  EngramMemoryBuiltin, EngramMemoryDefinitionOptions, EngramMemorySessionBindingActivation, EngramMemoryToolCall,
} from '../integrations/mcp/memory.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import {
  verifyH2AMandateCarrier, type H2AMandateTrustRootPort, type H2AMandateVerification, type VerifiedH2AMandateV1,
} from '../runtime/h2a-mandate-verifier.js';
import type { MemoryServiceSessionDb } from '../session-db/open.js';
import type { RecordWrite } from '../storage/atomic.js';
import {
  ClusterMeshMemoryDegradedError, createKernelMemoryStore, createKernelSessionDb, createMemoryAccessPort, createSessionCallerDirectory,
  entryMatchesCitation, MemoryAccessInputError, MemoryAccessUnauthorizedError, MemoryStoreTransientError, sealedTurnRecord, SessionCallerMismatchError,
  type MemoryAccessAuthorityRequest, type MemoryAccessPort, type MemoryAccessPortOptions, type SessionCallerDirectory,
  type SessionFrontIngestInput, type SessionFrontIngestReceipt,
} from './access-port.js';
import { createJournalReader } from './journal-reader.js';
import { assembleRecall, type RecallOptions } from './recall-view.js';
import {
  buildSessionContextBinding, MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT, mcpMandateVerificationState, readSessionCallerFromMcpMeta,
  type SessionCallerRefV1, type SessionMandateHeaderV1, type SessionReaderFactsV1,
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
  /** What a recall may read beside the journal. Absent: the service recalls nothing. */
  readonly recall?: RecallOptions;
}

export interface ResolvedMemorySession {
  readonly binding: NonNullable<ReturnType<typeof buildSessionContextBinding>>;
  readonly enrollment: { readonly enrolled: boolean; readonly workspace_id: string };
}

/** One governed tool call; the service fixes the scope its trusted context must name. */
export type MemoryServiceToolCall = Omit<EngramMemoryToolCall, 'scope'>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The published session event names itself; every other body is the citation ingest. */
export const isSessionEventEnvelope = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && value.schemaVersion === 'engram.session-event/v1';

export interface MemoryServiceCore {
  /** The one tenant and workspace this service answers for. */
  readonly scope: { readonly tenantId: string; readonly workspaceId: string };
  readonly port: MemoryAccessPort;
  readonly enrollment: WorkspaceEnrollment;
  readonly callers: SessionCallerDirectory;
  /** Record through `journal`, `ingest` or `recordSessionEvent`: until a restart, a recall sees only what they recorded. */
  readonly sessionFront: SessionFrontProvider;
  readonly journal: MemoryJournalDelivery;
  /** Ordinary recording through the published front, without journal capture. */
  recordSessionEvent(envelope: unknown, authority: MemoryAccessAuthorityRequest):
    ReturnType<ReturnType<SessionFrontProvider['ordinaryFor']>['recordSessionEvent']>;
  /** Bind the session a verified principal presents on a memory tool call; null when it may not. */
  resolveSession(input: { readonly principalRef: string; readonly meta: unknown; readonly header?: SessionMandateHeaderV1 }):
    Promise<ResolvedMemorySession | null>;
  /** The mandate of a call, when it is verified now, scoped to this workspace and grants the right. */
  authorize(authority: MemoryAccessAuthorityRequest, right: string): Promise<VerifiedH2AMandateV1>;
  /** Ingest one session event or one cited turn of the caller's own session, for the verified principal. */
  ingest(input: unknown, authority: MemoryAccessAuthorityRequest, caller: { readonly principalRef: string; readonly session: SessionCallerRefV1 }):
    Promise<RawSessionEventReceipt | SessionFrontIngestReceipt>;
  /** The recall block of the caller's own worktree and role, for a session start or a
   * compaction. It records no event; undefined when the host composed no recall. `readerFacts`
   * is the recorded authorisation of the calling CLI, read for this call; absent: references only. */
  recall(session: SessionCallerRefV1, authority: MemoryAccessAuthorityRequest, readerFacts?: SessionReaderFactsV1, signal?: AbortSignal): Promise<string | undefined>;
  /** Call one governed memory tool in process, under the binding `resolveSession` returned. */
  callTool(call: MemoryServiceToolCall): Promise<Record<string, unknown>>;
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
  const isEnrolled = async (): Promise<boolean> => (await enrollment.status()).enrolled;
  const callers = createSessionCallerDirectory({ kernel, scopeRef: options.scopeRef, now: () => new Date(clock()) });
  const port = createMemoryAccessPort({
    mode: options.mode, remote: options.remote, trustRoot, storeId: options.storeId, fenceId: options.fenceId, tenantId, workspaceId,
    audit: options.audit, drainUnit: options.drainUnit, clock, probeBudgetMs: options.probeBudgetMs, drainLeaseMs: options.drainLeaseMs,
    store: createKernelMemoryStore({ kernel, outbox: sessionDb.outbox, storeId: options.storeId, fenceId: options.fenceId }),
    outbox: sessionDb.outbox, sessionDb: turns, isEnrolled,
  });
  const sessionFront = await createSessionFrontProvider({
    modules: options.modules, kernel, scope, clock,
    isEnrolled,
    readySlices: () => {
      const { state, userVisibleBanner } = port.status();
      return state === 'healthy' || userVisibleBanner === null ? { readySlices: [], syncState: 'synced' }
        : { readySlices: [], syncState: 'queued-degraded', degradedBanner: userVisibleBanner };
    },
  });
  const now = (): number => Date.parse(clock());
  const reader = options.recall === undefined ? undefined : createJournalReader({ journal: sessionFront.journal, now,
    retentionDays: options.recall.retentionDays, maxEvents: options.recall.maxEvents });
  // The first recall must not wait for the index. An unreadable journal does not
  // stop the service: the block says "unknown" and the index is tried again.
  await reader?.ready().catch(() => undefined);

  /** A duplicate is followed too: it may confirm a commit whose answer was lost. */
  const follow = (receipt: RawSessionEventReceipt): void => reader?.note(receipt);

  const verifyRight = async (authority: MemoryAccessAuthorityRequest, right: string) => {
    const verification = await verifyH2AMandateCarrier(authority?.carrier, trustRoot, { now: clock() });
    if (!verification.ok) throw new MemoryAccessUnauthorizedError(`mandate verification refused: ${verification.code} (${verification.reason})`);
    const { mandate } = verification;
    if (mandate.scope !== workspaceId || !mandate.rights.includes(right)) {
      throw new MemoryAccessUnauthorizedError(`the call requires ${right} on its workspace`);
    }
    return { mandate, verification };
  };
  const admit = async (input: unknown, authority: MemoryAccessAuthorityRequest) => {
    const { mandate, verification } = await verifyRight(authority, MEMORY_CAPTURE_RIGHT);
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

  /** A cited turn must be the sealed one. Not sealed yet, it is sealed with the
   * event when the event carries the very text its digest names; a withheld or
   * truncated text seals nothing, so the full turn can still be ingested later.
   * This only reads: undefined when there is nothing to seal. */
  const turnToSeal = async (envelope: RawSessionEventEnvelope): Promise<RecordWrite | undefined> => {
    const citation = citedSessionTurn(envelope);
    if (citation === undefined) return undefined;
    const sealed = await turns.readEntry(citation.sessionId, citation.entryId);
    if (sealed !== null) {
      if (entryMatchesCitation(sealed, citation, undefined)) return undefined;
      throw new MemoryAccessInputError('the session event cites a turn that is sealed differently');
    }
    const text = envelope.payload.kind === 'speech_turn' ? envelope.payload.boundedTurnText : undefined;
    return text === undefined || sha256Digest(text) !== citation.contentDigest ? undefined : sealedTurnRecord({ ...citation, transcriptUtf8: text });
  };
  const principalFor = (mandate: VerifiedH2AMandateV1): string => options.principalOf?.(mandate) ?? mandate.instance;
  const commitSessionFirst = async (envelope: RawSessionEventEnvelope, caller: VerifiedSessionCaller, principalRef?: string): Promise<RecordWrite | undefined> => {
    await callers.note(caller.session, principalRef ?? principalFor(caller.mandate));
    return turnToSeal(envelope);
  };
  const bindingOf = (envelope: RawSessionEventEnvelope, verification: H2AMandateVerification) =>
    buildSessionContextBinding({ call: { transport: 'journal', envelope }, identity: scope, mandateVerification: { state: 'verified', verification } });

  const deliver = (input: unknown, authority: MemoryAccessAuthorityRequest, principalRef?: string) => degradable(async () => {
    const { envelope, verification, caller } = await admit(input, authority);
    if (!(await enrollment.status()).enrolled) throw new MemoryJournalDisabledError();
    const turn = await commitSessionFirst(envelope, caller, principalRef);
    const binding = bindingOf(envelope, verification);
    const { recorded } = await sessionFront.journalFor(caller, turn).noteSessionEvent(envelope, binding === undefined ? {} : { binding });
    if (recorded.ok) {
      follow(recorded.value);
      return recorded.value;
    }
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
    scope: Object.freeze(scope), port, enrollment, callers, sessionFront,
    journal: Object.freeze({ deliver: (input: unknown, authority: MemoryAccessAuthorityRequest) => deliver(input, authority) }),
    authorize: async (authority: MemoryAccessAuthorityRequest, right: string) => (await verifyRight(authority, right)).mandate,
    ingest: (input: unknown, authority: MemoryAccessAuthorityRequest,
      { principalRef, session }: { readonly principalRef: string; readonly session: SessionCallerRefV1 }) => degradable(async () => {
      await verifyRight(authority, MEMORY_CAPTURE_RIGHT);
      const named = isSessionEventEnvelope(input)
        ? input.sessionPseudoId === session.sessionPseudoId && input.derivedWorktreeId === session.derivedWorktreeId
        : isRecord(input) && isRecord(input.citation) && input.citation.sessionId === session.sessionPseudoId;
      if (!named) throw new MemoryAccessInputError('the ingest body names another session than its call');
      return isSessionEventEnvelope(input) ? deliver(input, authority, principalRef)
        : port.ingestSessionTurn(input as unknown as SessionFrontIngestInput, authority);
    }),
    recall: (session: SessionCallerRefV1, authority: MemoryAccessAuthorityRequest, readerFacts?: SessionReaderFactsV1, signal?: AbortSignal) => degradable(async () => {
      if (options.recall === undefined || reader === undefined) return undefined;
      const { mandate, verification } = await verifyRight(authority, MEMORY_CONTEXT_ASSEMBLE_RIGHT);
      if (!await isEnrolled()) throw new MemoryJournalDisabledError();
      const binding = buildSessionContextBinding({ call: { transport: 'journal', envelope: session }, identity: scope,
        mandateVerification: { state: 'verified', verification }, readerFacts });
      if (binding === undefined) throw new MemoryAccessInputError('the recall names no session');
      // A session keeps its own text without an authorisation, so its caller is
      // checked first. It is not noted: a recall writes nothing.
      await callers.check(session, principalFor(mandate));
      return assembleRecall({ binding, decide: sessionFront.disclose, reader, options: options.recall, now: now(), signal });
    }),
    callTool: async (call: MemoryServiceToolCall) => {
      if (tools === undefined || builtin === undefined) throw new Error('the memory service composes no governed tools');
      await builtin.load(); // memoized: the registry of the host and this call share one runtime
      return tools.callEngramMemoryTool(builtin, { ...call, scope });
    },
    recordSessionEvent: (input: unknown, authority: MemoryAccessAuthorityRequest) => degradable(async () => {
      const { envelope, caller } = await admit(input, authority);
      const turn = await commitSessionFirst(envelope, caller);
      const recorded = await sessionFront.ordinaryFor(caller, turn).recordSessionEvent(envelope);
      if (recorded.ok) follow(recorded.value);
      return recorded;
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
