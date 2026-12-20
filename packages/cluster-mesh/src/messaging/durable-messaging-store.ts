import type {
  AckMessageRequest, AckMessageResult, PopMessageRequest, PopMessageResult,
  SubscribeMessagesRequest, SubscribeMessagesResult,
} from './delivery-contracts.js';
import type {
  MailboxId, MessagingProductContext, PutMessageRequest, PutMessageResult,
} from './message-contracts.js';
import type {
  NativeDrainAcquireResult, NativeDrainCoordinatorPort, NativeDrainFence, NativeDrainImportResult,
} from './native-drain-contracts.js';
import type { MessageTopicRoutePort, MessagingProductAuthorizationPort } from './product-authorization.js';
import { resolveMessagingOptions, type ResolvedMessagingOptions } from './local-support.js';
import {
  DEFAULT_CLEANUP_BATCH_SIZE, DEFAULT_CLEANUP_INTERVAL_MS,
  DEFAULT_MESSAGING_RETENTION_MS, type DurableMessagingOptions, type DurableMessagingPort,
  type MailboxHealthResult, type MessagingSqlRunner, type PurgeMailboxResult, type PurgeRegistrationResult,
} from './durable-contracts.js';
import { DurableAckOp } from './durable-ack-op.js';
import { DurableDeliveryOp } from './durable-delivery-op.js';
import { DurableDrainFenceOps } from './durable-drain-fence.js';
import { importDurableBatch } from './durable-drain-import.js';
import { DurablePutOp } from './durable-put-op.js';
import { DurableCleanupScheduler } from './durable-cleanup-scheduler.js';
import { DurableSubscriptionOp } from './durable-subscription-op.js';
import {
  bindDurableMailboxOwner, purgeDurableMailbox, purgeDurableRegistration,
  readDurableMailboxHealth, readDurableMailboxOwner,
} from './durable-maintenance.js';

export class DurableMessagingStore implements DurableMessagingPort {
  readonly retentionMs: number;
  private readonly options: ResolvedMessagingOptions;
  private readonly cleanup: DurableCleanupScheduler;
  private readonly puts: DurablePutOp;
  private readonly deliveries: DurableDeliveryOp;
  private readonly acks: DurableAckOp;
  private readonly subscriptions: DurableSubscriptionOp;
  private readonly fences: DurableDrainFenceOps;
  private readonly onSignal: () => void;

  constructor(private readonly input: {
    readonly runner: MessagingSqlRunner;
    readonly options: DurableMessagingOptions;
    readonly authorization: MessagingProductAuthorizationPort;
    readonly routes: MessageTopicRoutePort;
  }) {
    const retentionMs = input.options.retentionMs ?? DEFAULT_MESSAGING_RETENTION_MS;
    if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) {
      throw new RangeError('Invalid durable messaging retentionMs');
    }
    this.retentionMs = retentionMs;
    this.options = resolveMessagingOptions(input.options);
    this.cleanup = new DurableCleanupScheduler(
      input.options.cleanupBatchSize ?? DEFAULT_CLEANUP_BATCH_SIZE,
      input.options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS,
    );
    this.onSignal = (): void => { this.subscriptions.signal(); };
    this.puts = new DurablePutOp(
      input.runner, this.options, input.authorization, input.routes,
      this.onSignal, this.retentionMs, this.cleanup,
    );
    this.deliveries = new DurableDeliveryOp(input.runner, this.options, input.authorization, this.cleanup);
    this.acks = new DurableAckOp(input.runner, this.options, input.authorization, this.onSignal, this.cleanup);
    this.subscriptions = new DurableSubscriptionOp(
      input.runner, this.options, input.authorization, this.deliveries,
    );
    this.fences = new DurableDrainFenceOps(input.runner, this.options);
  }

  put(input: PutMessageRequest): Promise<PutMessageResult> { return this.puts.put(input); }
  putWithRegistration(input: PutMessageRequest, registrationId: string): Promise<PutMessageResult> {
    return this.puts.put(input, registrationId);
  }
  pop(input: PopMessageRequest): Promise<PopMessageResult> { return this.deliveries.pop(input); }
  subscribe(input: SubscribeMessagesRequest): Promise<SubscribeMessagesResult> {
    return this.subscriptions.subscribe(input);
  }
  ack(input: AckMessageRequest): Promise<AckMessageResult> { return this.acks.ack(input); }
  acquire(input: Parameters<NativeDrainCoordinatorPort['acquire']>[0]): Promise<NativeDrainAcquireResult> {
    return this.fences.acquire(input);
  }
  renew(input: Parameters<NativeDrainCoordinatorPort['renew']>[0]): Promise<NativeDrainFence | null> {
    return this.fences.renew(input);
  }
  release(input: Parameters<NativeDrainCoordinatorPort['release']>[0]): Promise<boolean> {
    return this.fences.release(input);
  }
  importBatch(input: Parameters<NativeDrainCoordinatorPort['importBatch']>[0]): Promise<NativeDrainImportResult> {
    return importDurableBatch({
      runner: this.input.runner, options: this.options,
      preparePut: (req) => this.puts.prepare(req), onSignal: this.onSignal,
      retentionMs: this.retentionMs, cleanup: this.cleanup,
    }, input);
  }
  bindMailboxOwner(mailboxId: MailboxId, ownerPrincipalId: string): Promise<void> {
    return bindDurableMailboxOwner(this.input.runner, mailboxId, ownerPrincipalId);
  }
  mailboxOwner(mailboxId: MailboxId): Promise<string | null> {
    return readDurableMailboxOwner(this.input.runner, mailboxId);
  }
  mailboxHealth(input: {
    readonly context: MessagingProductContext; readonly mailboxId: MailboxId; readonly resetExpired?: boolean;
  }): Promise<MailboxHealthResult> {
    return readDurableMailboxHealth(
      this.input.runner, this.options, this.input.authorization, input, this.cleanup.batchSize,
    );
  }
  purgeMailbox(input: {
    readonly context: MessagingProductContext; readonly mailboxId: MailboxId;
  }): Promise<PurgeMailboxResult> {
    return purgeDurableMailbox(this.input.runner, this.input.authorization, input, this.onSignal);
  }
  purgeRegistration(registrationId: string): Promise<PurgeRegistrationResult> {
    return purgeDurableRegistration(this.input.runner, registrationId, this.onSignal);
  }
  async close(): Promise<void> {
    this.subscriptions.closeAll('store_restarted');
    await this.input.runner.close();
  }
}
