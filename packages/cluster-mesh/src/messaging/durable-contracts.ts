import type { BoundedLocalMessagingOptions } from './bounded-local-options.js';
import type {
  AckMessageRequest,
  AckMessageResult,
  ClusterMeshMessagingPort,
  PopMessageRequest,
  PopMessageResult,
} from './delivery-contracts.js';
import type {
  MailboxId,
  MessagingProductContext,
  PutMessageRequest,
  PutMessageResult,
} from './message-contracts.js';
import type { NativeDrainCoordinatorPort } from './native-drain-contracts.js';

/** Configurable design default (NOT an owner decision): 14 days max retention. */
export const DEFAULT_MESSAGING_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Default max rows processed per category in a bounded cleanup pass. */
export const DEFAULT_CLEANUP_BATCH_SIZE = 100;

/** Default minimum interval between automatic cleanup passes (ms). */
export const DEFAULT_CLEANUP_INTERVAL_MS = 5_000;

export const MESSAGING_TABLES = [
  'cm_msg_schema_version',
  'cm_msg_messages',
  'cm_msg_mailboxes',
  'cm_msg_deliveries',
  'cm_msg_ack_tombstones',
  'cm_msg_drains',
] as const;

export type MessagingTableName = (typeof MESSAGING_TABLES)[number];
export type MessagingSqlDialect = 'sqlite' | 'postgres';
export type MessagingSqlValue = string | number | null;

export interface MessagingSqlResult {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly rowCount?: number | null;
}

export interface MessagingSqlSession {
  execute(statement: {
    readonly text: string;
    readonly values: readonly MessagingSqlValue[];
  }): Promise<MessagingSqlResult>;
}

export interface MessagingSqlRunner {
  readonly dialect: MessagingSqlDialect;
  readonly schema: string | null;
  table(name: MessagingTableName): string;
  run<T>(readOnly: boolean, operation: (session: MessagingSqlSession) => Promise<T>): Promise<T>;
  close(): Promise<void> | void;
}

export interface DurableMessagingOptions extends BoundedLocalMessagingOptions {
  /** Optional retention ceiling in ms (design default: 14 days). */
  readonly retentionMs?: number;
  /** Max rows processed per category in a bounded cleanup pass (default: 100). */
  readonly cleanupBatchSize?: number;
  /** Minimum interval between automatic cleanup passes in ms (default: 5000). */
  readonly cleanupIntervalMs?: number;
}

export interface MailboxHealthCounts {
  readonly pending: number;
  readonly oldestPendingAt: string | null;
  readonly expiredSinceLastPop: number;
  readonly quarantined: number;
}

export type MailboxHealthResult =
  | { readonly ok: true; readonly health: MailboxHealthCounts }
  | { readonly ok: false; readonly reason: 'forbidden' | 'unavailable' };

export type PurgeMailboxResult =
  | { readonly ok: true; readonly purgedDeliveries: number; readonly purgedMessages: number }
  | { readonly ok: false; readonly reason: 'forbidden' | 'unavailable' };

export type PurgeRegistrationResult =
  | { readonly ok: true; readonly purgedDeliveries: number; readonly purgedMessages: number }
  | { readonly ok: false; readonly reason: 'unavailable' };

export interface DurableMessagingPort
  extends ClusterMeshMessagingPort, NativeDrainCoordinatorPort {
  readonly retentionMs: number;
  bindMailboxOwner(mailboxId: MailboxId, ownerPrincipalId: string): Promise<void>;
  mailboxOwner(mailboxId: MailboxId): Promise<string | null>;
  mailboxHealth(input: {
    readonly context: MessagingProductContext;
    readonly mailboxId: MailboxId;
    readonly resetExpired?: boolean;
  }): Promise<MailboxHealthResult>;
  purgeMailbox(input: {
    readonly context: MessagingProductContext;
    readonly mailboxId: MailboxId;
  }): Promise<PurgeMailboxResult>;
  /**
   * Deletes all messages, deliveries (including leased ones), and tombstones
   * tagged with `registrationId`.
   *
   * Trust boundary: intentionally performs no owner-principal check itself.
   * Callers MUST verify ownership before invoking (e.g. `DossierReturnStore.close`
   * checks `ownerPrincipalId` against the caller) and `registrationId` must be a
   * server-minted opaque identifier. Never expose directly to untrusted callers.
   */
  purgeRegistration(registrationId: string): Promise<PurgeRegistrationResult>;
  putWithRegistration(
    input: PutMessageRequest,
    registrationId: string,
  ): Promise<PutMessageResult>;
  close(): Promise<void>;
}

/** Workstation-facing pop/ack/health-only view (no put, no drain ingress). */
export interface WorkstationMailboxPort {
  pop(input: PopMessageRequest): Promise<PopMessageResult>;
  ack(input: AckMessageRequest): Promise<AckMessageResult>;
  mailboxHealth(input: {
    readonly context: MessagingProductContext;
    readonly mailboxId: MailboxId;
    readonly resetExpired?: boolean;
  }): Promise<MailboxHealthResult>;
}

export const createWorkstationMailboxPort = (
  store: DurableMessagingPort,
): WorkstationMailboxPort => Object.freeze({
  pop: (input: PopMessageRequest) => store.pop(input),
  ack: (input: AckMessageRequest) => store.ack(input),
  mailboxHealth: (input: {
    readonly context: MessagingProductContext;
    readonly mailboxId: MailboxId;
    readonly resetExpired?: boolean;
  }) => store.mailboxHealth(input),
});
