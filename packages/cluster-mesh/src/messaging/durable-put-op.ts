import { canonicalBytes, canonicalJson } from './canonical-json.js';
import {
  DELIVERY_OVERHEAD_BYTES,
  MESSAGE_OVERHEAD_BYTES,
  type PreparedPut,
} from './local-model.js';
import { authorizeProduct, type ResolvedMessagingOptions } from './local-support.js';
import type { MeshMessage, PutMessageRequest, PutMessageResult } from './message-contracts.js';
import type {
  MessageTopicRoutePort,
  MessagingProductAuthorizationPort,
} from './product-authorization.js';
import { putFingerprint } from './validation.js';
import type { MessagingSqlRunner } from './durable-contracts.js';
import { DurableCleanupScheduler } from './durable-cleanup-scheduler.js';
import { decodeMessageRow } from './durable-sql-decoders.js';
import { mutateDurablePut } from './durable-sql-put.js';

export type DurablePreparePutResult =
  | { readonly ok: true; readonly prepared: PreparedPut }
  | { readonly ok: false; readonly reason: Extract<PutMessageResult, { ok: false }>['reason'] };

export class DurablePutOp {
  constructor(
    private readonly runner: MessagingSqlRunner,
    private readonly options: ResolvedMessagingOptions,
    private readonly authorization: MessagingProductAuthorizationPort,
    private readonly routes: MessageTopicRoutePort,
    private readonly onSignal: () => void,
    private readonly retentionMs?: number,
    private readonly cleanup: DurableCleanupScheduler = new DurableCleanupScheduler(),
  ) {}

  private nowMs(): number | null {
    const value = this.options.now().getTime();
    return Number.isFinite(value) ? value : null;
  }

  async put(input: PutMessageRequest, registrationId: string | null = null): Promise<PutMessageResult> {
    const fingerprint = putFingerprint(input);
    if (fingerprint === null) return { ok: false, reason: 'invalid_message' };
    const auth = await authorizeProduct(this.authorization, input.context, 'message:put', input.destination);
    if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
    const scope = canonicalJson([input.context.principalId, input.destination, input.idempotencyKey]);
    const replay = await this.runner.run(true, async (s) => {
      const row = (await s.execute({
        text: `SELECT "fingerprint","mailbox_ids_json","message_json","bytes"
          FROM ${this.runner.table('cm_msg_messages')} WHERE "idempotency_scope" = $1`,
        values: [scope],
      })).rows[0];
      return row ? decodeMessageRow(row) : undefined;
    });
    if (replay) {
      if (replay.fingerprint !== fingerprint) return { ok: false, reason: 'idempotency_conflict' };
      const routeAuth = await this.authorizeRoutes(input, replay.mailboxIds);
      if (routeAuth) return routeAuth;
      return {
        ok: true, outcome: 'idempotent_replay',
        messageId: replay.message.messageId, mailboxIds: replay.mailboxIds,
      };
    }
    const prepared = await this.prepareAuthorized(input, fingerprint, scope);
    if (!prepared.ok) return prepared;
    const mutation = await this.runner.run(false, async (s) => {
      const nowMs = this.nowMs();
      if (nowMs === null) return { error: 'unavailable' } as const;
      const cleaned = await this.cleanup.maybeRun(this.runner, s, nowMs, this.options.ackTombstoneTtlMs);
      const first = await mutateDurablePut(
        this.runner, s, this.options, prepared.prepared, registrationId, this.retentionMs,
      );
      if ('error' in first && first.error === 'capacity_exhausted' && cleaned === null) {
        await this.cleanup.maybeRun(this.runner, s, nowMs, this.options.ackTombstoneTtlMs, true);
        return mutateDurablePut(
          this.runner, s, this.options, prepared.prepared, registrationId, this.retentionMs,
        );
      }
      return first;
    });
    if ('error' in mutation) return { ok: false, reason: mutation.error };
    if (mutation.outcome === 'idempotent_replay') {
      const routeAuth = await this.authorizeRoutes(input, mutation.mailboxIds);
      if (routeAuth) return routeAuth;
    } else {
      this.onSignal();
    }
    return { ok: true, ...mutation };
  }

  async prepare(input: PutMessageRequest): Promise<DurablePreparePutResult> {
    const fingerprint = putFingerprint(input);
    if (fingerprint === null) return { ok: false, reason: 'invalid_message' };
    const auth = await authorizeProduct(this.authorization, input.context, 'message:put', input.destination);
    if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
    return this.prepareAuthorized(
      input, fingerprint, canonicalJson([input.context.principalId, input.destination, input.idempotencyKey]),
    );
  }

  private async prepareAuthorized(
    input: PutMessageRequest, fingerprint: string, idempotencyScope: string,
  ): Promise<DurablePreparePutResult> {
    const mailboxIds = await this.resolveRoutes(input);
    if (!mailboxIds) return { ok: false, reason: 'route_unresolved' };
    const routeAuth = await this.authorizeRoutes(input, mailboxIds);
    if (routeAuth) return routeAuth;
    const nowMs = this.nowMs();
    if (nowMs === null) return { ok: false, reason: 'unavailable' };
    const messageId = this.options.id('message');
    if (!messageId) return { ok: false, reason: 'unavailable' };
    const body = JSON.parse(fingerprint) as Omit<MeshMessage,
      'version' | 'messageId' | 'producerPrincipalId' | 'enqueuedAt'>;
    const message: MeshMessage = {
      version: 'sentropic.cluster-mesh.message/v1', messageId,
      producerPrincipalId: input.context.principalId, ...body,
      enqueuedAt: new Date(nowMs).toISOString(),
    };
    const canonicalSize = canonicalBytes(message);
    if (canonicalSize > this.options.maxMessageBytes) return { ok: false, reason: 'invalid_message' };
    const deliveryIds = mailboxIds.map(() => this.options.id('delivery'));
    if (deliveryIds.some((id) => !id) || new Set(deliveryIds).size !== deliveryIds.length) {
      return { ok: false, reason: 'unavailable' };
    }
    return {
      ok: true,
      prepared: {
        producerPrincipalId: input.context.principalId, idempotencyScope, fingerprint,
        mailboxIds, deliveryIds, message, messageBytes: canonicalSize + MESSAGE_OVERHEAD_BYTES,
        deliveryBytes: mailboxIds.reduce((total, mailboxId, index) =>
          total + DELIVERY_OVERHEAD_BYTES + Buffer.byteLength(mailboxId, 'utf8')
            + Buffer.byteLength(deliveryIds[index], 'utf8'), 0),
      },
    };
  }

  private async resolveRoutes(input: PutMessageRequest): Promise<readonly string[] | null> {
    if (input.destination.kind === 'mailbox') return [input.destination.mailboxId];
    try {
      const resolved = await this.routes.resolve({
        context: input.context, topicId: input.destination.topicId,
      });
      if (!Array.isArray(resolved) || resolved.some((id) => typeof id !== 'string' || !id)) return null;
      const unique = [...new Set(resolved)].sort();
      return unique.length > 0 ? unique : null;
    } catch { return null; }
  }

  private async authorizeRoutes(
    input: PutMessageRequest, mailboxIds: readonly string[],
  ): Promise<Extract<PutMessageResult, { ok: false }> | null> {
    if (input.destination.kind === 'mailbox') return null;
    for (const mailboxId of mailboxIds) {
      const auth = await authorizeProduct(
        this.authorization, input.context, 'message:route', { kind: 'mailbox', mailboxId },
      );
      if (auth !== 'allowed') return { ok: false, reason: auth === 'forbidden' ? 'forbidden' : 'unavailable' };
    }
    return null;
  }
}
