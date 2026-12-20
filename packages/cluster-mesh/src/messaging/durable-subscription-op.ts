import type {
  MessageDelivery, MessageSubscription, MessageSubscriptionTerminal,
  SubscribeMessagesRequest, SubscribeMessagesResult,
} from './delivery-contracts.js';
import { DurableDeliveryOp } from './durable-delivery-op.js';
import { authorizeProduct, duration, type ResolvedMessagingOptions } from './local-support.js';
import type { MessagingProductAuthorizationPort } from './product-authorization.js';
import { validContext } from './validation.js';
import type { MessagingSqlRunner } from './durable-contracts.js';
import { isMailboxOwnerAllowed } from './durable-sql-cleanup.js';

export class DurableSubscriptionOp {
  private readonly active = new Map<string, DurableMessageSubscription>();
  private signalVersion = 0;
  private readonly waiters = new Set<() => void>();

  constructor(
    private readonly runner: MessagingSqlRunner,
    private readonly options: ResolvedMessagingOptions,
    private readonly authorization: MessagingProductAuthorizationPort,
    private readonly deliveries: DurableDeliveryOp,
  ) {}

  signal(): void {
    this.signalVersion += 1;
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }

  waitForSignal(version: number, timeoutMs = 25): Promise<void> {
    if (version !== this.signalVersion) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  closeAll(reason: MessageSubscriptionTerminal['reason']): void {
    for (const sub of [...this.active.values()]) sub.terminate(reason);
  }

  async subscribe(input: SubscribeMessagesRequest): Promise<SubscribeMessagesResult> {
    const timeoutMs = duration(input.visibilityTimeoutMs, this.options.defaultVisibilityTimeoutMs, this.options.maxVisibilityTimeoutMs);
    const maxInFlight = input.maxInFlight ?? 1;
    if (!validContext(input.context) || !input.mailboxId || timeoutMs === null
      || !Number.isSafeInteger(maxInFlight) || maxInFlight <= 0 || maxInFlight > this.options.maxMessages) {
      return { ok: false, reason: 'unavailable' };
    }
    const ownerOk = await this.runner.run(true, (s) => isMailboxOwnerAllowed(this.runner, s, input.mailboxId, input.context.principalId));
    if (!ownerOk) return { ok: false, reason: 'forbidden' };
    const auth = await authorizeProduct(this.authorization, input.context, 'message:subscribe', { kind: 'mailbox', mailboxId: input.mailboxId });
    if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
    if (this.active.size >= this.options.maxSubscriptions) return { ok: false, reason: 'subscription_capacity_exhausted' };
    const subscriptionId = this.options.id('subscription');
    if (!subscriptionId || this.active.has(subscriptionId)) return { ok: false, reason: 'unavailable' };
    const subscription = new DurableMessageSubscription({
      subscriptionId, request: input, timeoutMs, maxInFlight,
      getVersion: () => this.signalVersion, waitForSignal: (v) => this.waitForSignal(v),
      authorization: this.authorization, deliveries: this.deliveries,
      onClose: () => { this.active.delete(subscriptionId); this.signal(); },
    });
    this.active.set(subscriptionId, subscription);
    return { ok: true, subscription };
  }
}

class DurableMessageSubscription implements MessageSubscription, AsyncIterator<MessageDelivery> {
  readonly subscriptionId: string;
  readonly mailboxId: string;
  readonly terminal: Promise<MessageSubscriptionTerminal>;
  private terminalResult?: MessageSubscriptionTerminal;
  private resolveTerminal!: (value: MessageSubscriptionTerminal) => void;

  constructor(private readonly input: {
    readonly subscriptionId: string; readonly request: SubscribeMessagesRequest;
    readonly timeoutMs: number; readonly maxInFlight: number;
    readonly getVersion: () => number; readonly waitForSignal: (version: number) => Promise<void>;
    readonly authorization: MessagingProductAuthorizationPort; readonly deliveries: DurableDeliveryOp;
    readonly onClose: () => void;
  }) {
    this.subscriptionId = input.subscriptionId;
    this.mailboxId = input.request.mailboxId;
    this.terminal = new Promise((resolve) => { this.resolveTerminal = resolve; });
  }

  [Symbol.asyncIterator](): AsyncIterator<MessageDelivery> { return this; }

  async next(): Promise<IteratorResult<MessageDelivery>> {
    while (!this.terminalResult) {
      const version = this.input.getVersion();
      const candidate = await this.input.deliveries.peek(this.mailboxId, this.subscriptionId, this.input.maxInFlight);
      if (candidate === 'unavailable') return this.terminate('unavailable');
      if (!candidate) { await this.input.waitForSignal(version); continue; }
      const decision = await authorizeProduct(this.input.authorization, this.input.request.context, 'message:push',
        { kind: 'delivery', mailboxId: candidate.mailboxId, messageId: candidate.messageId, deliveryId: candidate.deliveryId });
      if (decision !== 'allowed') return this.terminate(decision === 'forbidden' ? 'authorization_revoked' : 'unavailable');
      const claimed = await this.input.deliveries.claimCandidate(candidate, this.input.request.context.principalId, this.input.timeoutMs, this.subscriptionId);
      if (claimed.kind === 'delivery') return { done: false, value: claimed.delivery };
      if (claimed.kind === 'unavailable') return this.terminate('unavailable');
    }
    return { done: true, value: undefined };
  }

  async return(): Promise<IteratorResult<MessageDelivery>> { await this.close(); return { done: true, value: undefined }; }
  async close(): Promise<void> { this.terminate('closed'); }

  terminate(reason: MessageSubscriptionTerminal['reason']): IteratorResult<MessageDelivery> {
    if (!this.terminalResult) {
      const terminal: MessageSubscriptionTerminal = { reason };
      this.terminalResult = terminal;
      this.resolveTerminal(terminal);
      this.input.onClose();
    }
    return { done: true, value: undefined };
  }
}
