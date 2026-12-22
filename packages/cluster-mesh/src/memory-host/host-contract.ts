// What the one local service and the memory agree on: the service gives a state
// folder, a clock, a transport and a lifecycle; the memory gives a handler.
import type { MemoryServiceCore, MemoryServiceOptions } from '../memory/service.js';
import type { SessionCallerRefV1, SessionReaderFactsV1 } from '../memory/session-binding.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import type { MemoryServiceSessionDb } from '../session-db/open.js';
import type { RecordedMoment } from './envelope.js';
import type { EnrolledWorkspaceV1 } from './registry.js';
import type { HookReplyV1, MemoryCli } from './wire.js';

export const MAX_BLOCK_BYTES = 7_500;
/** Between the 800 ms of one source of the recall and the 1,200 ms the hook waits. */
export const DEFAULT_RECALL_TIMEOUT_MS = 1_000;

/** Every reason a reply or a report gives. Stable, and never a text of a session. */
export type MemoryHostReason =
  | 'memory-message-invalid' | 'memory-text-refused' | 'memory-nothing-to-record' | 'memory-recall-unavailable'
  | 'memory-enrollment-absent' | 'memory-authority-absent' | 'memory-authority-refused' | 'memory-mandate-expired'
  | 'memory-binding-unavailable' | 'memory-state-unsafe' | 'memory-enrolment-invalid' | 'memory-store-busy' | 'memory-service-unavailable';

/** One call as the transport of the service delivers it. The token travels beside the message.
 * `status` needs no token and names the workspaces, their CLIs and dates: only a
 * transport private to the owner may carry it. It rejects with a coded error on a
 * damaged state; `hook` never rejects. */
export type MemoryHostRequest =
  | { readonly operation: 'hook'; readonly token?: string; readonly message: unknown }
  | { readonly operation: 'status' };
export interface MemoryHostTransport {
  /** Route the calls of the local clients here until the returned function is called. */
  mount(handler: (request: MemoryHostRequest) => Promise<HookReplyV1 | MemoryHostStatus>): () => void | Promise<void>;
}
export interface MemoryHostLifecycle {
  /** Run before the service exits. */
  onStop(stop: () => Promise<void>): void;
}
export interface MemoryRecallCall {
  readonly service: MemoryServiceCore;
  readonly sessionDb: MemoryServiceSessionDb;
  readonly session: SessionCallerRefV1;
  readonly authority: { readonly carrier: unknown };
  readonly cli: MemoryCli;
  readonly workspace: { readonly workspaceId: string; readonly root: string };
  readonly readerFacts: SessionReaderFactsV1;
  /** Aborts when the host stops waiting: the time is over, or the service closes. */
  readonly signal: AbortSignal;
}
export interface MemoryHostOptions {
  /** Private folder of the memory inside the state of the service. */
  readonly stateDir: string;
  readonly clock?: () => Date;
  readonly modules?: ClusterMeshModules;
  /** The entry id format of the journal reader, which finds the moment of a turn in it. */
  readonly journalEntryId: (moment: RecordedMoment, id: string) => string;
  /** The recall block of a session. Absent: no block. It runs beside the recording and never delays it. No block from
   * it is a failure: an empty memory has a block that says so. */
  readonly recall?: (call: MemoryRecallCall) => Promise<string | undefined>;
  readonly recallTimeoutMs?: number;
  /** A second masking of each text, after the one of the hook; null refuses the text. Absent: a text that still matches a secret rule is refused. */
  readonly screenText?: (text: string) => string | null;
  /** More options for the memory service of a workspace. */
  readonly serviceOptions?: (workspace: EnrolledWorkspaceV1) => Partial<MemoryServiceOptions>;
}

export interface MemoryHostStatus {
  readonly pid: number;
  readonly startedAt: string;
  readonly workspaces: readonly {
    readonly workspaceId: string; readonly recording: boolean; readonly retentionDays: number;
    /** Number of the last event in the journal. It survives a restart. Null when the journal is not open. */
    readonly position: string | null;
    readonly clients: readonly { readonly cli: MemoryCli; readonly access: 'active' | 'revoked' | 'expired'; readonly expiresAt: string;
      readonly receivesText: boolean; readonly recordedSinceStart: number }[];
  }[];
}
export interface MemoryHost {
  handle(request: MemoryHostRequest): Promise<HookReplyV1 | MemoryHostStatus>;
  status(): Promise<MemoryHostStatus>;
  close(): Promise<void>;
}
