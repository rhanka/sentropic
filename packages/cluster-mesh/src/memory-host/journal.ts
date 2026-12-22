// The journal of one enrolled workspace: its private SQLite file, the memory
// service over it, and the order in which its events are written.
import { createMemoryService, openSqliteSessionDb, type MemoryServiceSessionDb } from '../compose/memory.js';
import { loadEngramSessionFront } from '../loaders/mcp/memory.js';
import type { SessionDbPort } from '../memory/access-port.js';
import { createKernelSessionDb } from '../memory/kernel-bindings.js';
import type { MemoryServiceCore } from '../memory/service.js';
import { MEMORY_CAPTURE_RIGHT, type SessionCallerRefV1 } from '../memory/session-binding.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import { encodeCompoundKey } from '../storage/contracts.js';
import { workspaceTrustRoot } from './credentials.js';
import { createPseudonyms, MAX_TEXT_BYTES, sessionEventOf, storedText, textDigest, type Pseudonyms, type RecordedMoment } from './envelope.js';
import type { MemoryHostOptions } from './host-contract.js';
import { ensurePrivateFile, memoryStatePaths, readPrivateFile } from './paths.js';
import { readEnrolment, WORKSTATION_TENANT, type EnrolledClientV1, type EnrolledWorkspaceV1 } from './registry.js';

/** Where the session front of engram keeps its position (`src/engram-memory/session-front.ts`). */
const CURSOR_KEY = encodeCompoundKey(['session-front', 'cursor-v1']);

/** Another process, or another host of this one, holds the journal. */
export class MemoryStoreBusyError extends Error {
  readonly code = 'memory-store-busy' as const;
  constructor(cause: unknown) {
    super('the memory journal is already open in another service', { cause });
    this.name = 'MemoryStoreBusyError';
  }
}

export type RecordOutcome = 'recorded' | 'duplicate' | 'text-refused' | 'text-too-long';
export interface WorkspaceJournal {
  readonly service: MemoryServiceCore;
  readonly sessionDb: MemoryServiceSessionDb;
  readonly pseudonyms: Pseudonyms;
  /** One operation at a time: the next ordinal of a session depends on the previous commit. */
  inOrder<T>(run: () => Promise<T>): Promise<T>;
  /** Write each owner decision in the audit of the journal, once: its id is the idempotency key. */
  applyDecisions(workspace: EnrolledWorkspaceV1): Promise<void>;
  record(input: { readonly workspace: EnrolledWorkspaceV1; readonly client: EnrolledClientV1; readonly session: SessionCallerRefV1;
    readonly moment: RecordedMoment; readonly text: string }): Promise<RecordOutcome>;
  recordedSinceStart(cli: string): number;
  /** Number of the last event. It survives a restart. */
  position(): Promise<string | null>;
  close(): Promise<void>;
}
export interface JournalOptions extends Pick<MemoryHostOptions, 'stateDir' | 'journalEntryId' | 'serviceOptions'> {
  readonly clock: () => Date;
  readonly modules: ClusterMeshModules;
  readonly screenText: (text: string) => string | null;
}

const openSessionDb = (stateDir: string, workspaceId: string): MemoryServiceSessionDb => {
  const path = memoryStatePaths(stateDir).databaseFile(workspaceId);
  ensurePrivateFile(stateDir, path);
  try {
    return openSqliteSessionDb({ path, scope: { tenantId: WORKSTATION_TENANT, workspaceId }, principalId: 'memory-host' });
  } catch (error) {
    throw (error as { code?: unknown }).code === 'instance-busy' ? new MemoryStoreBusyError(error) : error;
  }
};

export const openWorkspaceJournal = async (opened: EnrolledWorkspaceV1, options: JournalOptions): Promise<WorkspaceJournal> => {
  const { stateDir, clock, modules, journalEntryId } = options;
  const { workspaceId } = opened;
  const { deriveSessionFrontIdempotencyKey: deriveKey } = await loadEngramSessionFront(modules);
  const pseudonyms = createPseudonyms(readPrivateFile(stateDir, memoryStatePaths(stateDir).pseudonymKeyFile(workspaceId)) ?? '');
  const sessionDb = openSessionDb(stateDir, workspaceId);
  let service: MemoryServiceCore;
  try {
    service = await createMemoryService({
      mode: 'embedded-local', remote: { probe: async () => undefined }, drainUnit: async () => undefined, audit: () => undefined,
      ...options.serviceOptions?.(opened),
      modules, sessionDb, tenantId: WORKSTATION_TENANT, workspaceId, scopeRef: `scope-${workspaceId}`, storeId: `memory-${workspaceId}`,
      fenceId: 'memory-host', clock: () => clock().toISOString(),
      trustRoot: workspaceTrustRoot(() => readEnrolment(stateDir).workspaces.find((workspace) => workspace.workspaceId === workspaceId)),
    });
  } catch (error) {
    await sessionDb.close();
    throw error;
  }
  const turns: SessionDbPort = createKernelSessionDb(sessionDb.kernel);
  const recorded = new Map<string, number>();
  let decisionsApplied = 0;
  let tail: Promise<unknown> = Promise.resolve();

  return Object.freeze({
    service, sessionDb, pseudonyms,
    inOrder: <T>(run: () => Promise<T>): Promise<T> => {
      const result = tail.then(run, run);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
    applyDecisions: async (workspace: EnrolledWorkspaceV1) => {
      for (const { id, enrolled, reasonRef } of workspace.decisions.slice(decisionsApplied)) {
        await service.enrollment.set({ enrolled, idempotencyKey: id, reasonRef }, { carrier: workspace.lifecycleMandate });
        decisionsApplied += 1;
      }
    },
    record: async ({ workspace, client, session, moment, text: raw }: Parameters<WorkspaceJournal['record']>[0]): Promise<RecordOutcome> => {
      // Normalised first: the screen reads the characters that will be on disk.
      const screened = options.screenText(storedText(raw));
      if (screened === null) return 'text-refused';
      const text = storedText(screened);
      if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return 'text-too-long';
      const authority = { carrier: client.mandate };
      const mandate = await service.authorize(authority, MEMORY_CAPTURE_RIGHT);
      const last = (await service.sessionFront.ingestedOrdinal(session.sessionPseudoId)) ?? 0;
      // A hook that ran twice sends the last event of the session again: same moment, same text.
      if (last > 0) {
        const previous = await turns.readEntry(session.sessionPseudoId, journalEntryId(moment, String(last)));
        if (previous?.contentDigest === textDigest(text)) return 'duplicate';
      }
      const ordinal = last + 1;
      const receipt = await service.journal.deliver(sessionEventOf({ workspace, session, pseudonyms, mandate, cli: client.cli, moment, text, ordinal,
        entryId: journalEntryId(moment, String(ordinal)), now: clock(), deriveKey }), authority);
      if (receipt.status !== 'recorded') return 'duplicate';
      recorded.set(client.cli, (recorded.get(client.cli) ?? 0) + 1);
      return 'recorded';
    },
    recordedSinceStart: (cli: string) => recorded.get(cli) ?? 0,
    position: () => sessionDb.kernel.readAggregate(CURSOR_KEY).then((row) => row?.value.data ?? '0', () => null),
    close: async () => {
      await tail;
      await service.close();
    },
  });
};
