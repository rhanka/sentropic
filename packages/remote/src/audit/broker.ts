import type { AuditSinkPort } from '../ports/remote.ts';

export type BrokerEvent =
  | 'upgrade-refused' | 'browser-connected' | 'trunk-connected' | 'link-disconnected' | 'link-quiet'
  | 'control-granted' | 'control-refused' | 'control-taken-over' | 'taken-back' | 'lost-link' | 'idle-released'
  | 'released' | 'uncertain' | 'protocol-error' | 'catalogue-omitted' | 'draining' | 'audit-unavailable'
  // Monday Option B admission, kill, quarantine, step-up & write-ahead op audit.
  | 'auth-refused' | 'timebox-expired' | 'site-kill-all' | 'revoke-request-ignored' | 'duplicate-key-quarantined'
  | 'step-up-consumed' | 'step-up-consume-intent' | 'step-up-consume-outcome' | 'site-reactivate' | 'quarantine-recovered'
  // r4 M8: the authorization fence advanced and every grant/ceremony/ticket died.
  | 'authorizations-invalidated'
  | 'term-ctl-intent' | 'term-ctl-outcome'
  | 'term-in-intent' | 'term-in-outcome'
  | 'sx-claude-intent' | 'sx-claude-outcome'
  | 'sx-input-intent' | 'sx-input-outcome'
  | 'sx-permission-intent' | 'sx-permission-outcome'
  | 'term-resize-intent' | 'term-resize-outcome'
  | 'term-stop-intent' | 'term-stop-outcome'
  // r3 durable lifecycle and reconciliation events (MONDAY.md §4.3.5, §4.3.9).
  | 'reconciled-no-outcome' | 'share-revoked' | 'broker-superseded'
  | 'broker-generation-unconfirmed' | 'clean-stop' | 'audit-probe'
  | 'control-state-persist-failed' | 'control-recover-challenged'
  // r4 §4.3.9/§4.3.2: authority window expiry, barrier completion, clock uncertainty.
  | 'broker-authority-expired' | 'predecessor-barrier-complete' | 'clock-uncertain'
  // §4.3.2: the per-lease deadline fired, which is its own loss, not a release.
  | 'lease-expired'
  // cond5 rows 12-13: the workstation failed or refused one channel.
  | 'catalogue-invalidated' | 'terminal-error'
  // cond5 row 16: the workstation released a live lease because its clock jumped.
  | 'clock-jump' | 'enrollment';

export function isBrokerLeaseLoss(event: BrokerEvent): boolean {
  return event === 'broker-generation-unconfirmed' || event === 'broker-authority-expired' ||
    event === 'broker-superseded' || event === 'clock-uncertain';
}

/**
 * Strictly allowlisted metadata carried on durable audit receipts (S5).
 * Never carries `dataB64`, typed bytes, prompts, pastes, tokens, keys, or raw IPs.
 *
 * This is the **input** shape: a caller may hand the broker generation over as
 * the internal counter (a number) or already as text. `sanitizeReceipt`
 * normalizes it, so the **stored** shape narrows it to a canonical decimal
 * string — see `BrokerReceiptMetaStored`.
 */
export interface BrokerReceiptMeta {
  readonly opId?: string;
  readonly orderId?: string;
  readonly phase?: 'intent' | 'outcome';
  readonly outcome?: 'pending' | 'applied' | 'refused' | 'uncertain';
  readonly reason?: string;
  readonly nodeId?: string;
  readonly sid?: string;
  readonly epoch?: number;
  readonly inSeq?: number;
  readonly origin?: 'user' | 'terminal-reply';
  readonly byteCount?: number;
  readonly connectionId?: string;
  /**
   * SHA-256 (lower-case hex) of the opaque handle of the card a phone answered. Only on
   * `sx-permission-*` rows: it ties both lines to the page's handle and never names the
   * request, its digest or the choice.
   */
  readonly approvalSha256?: string;
  readonly jti?: string;
  /**
   * S6 wording (r3): a responsive prior link proves two authenticated
   * connections **overlapped**. It is not a proof that two parties hold the
   * key, so the field no longer claims "simultaneous custody".
   */
  readonly priorLinkResponsive?: boolean;
  /**
   * Durable broker generation that emitted the intent (MONDAY.md §4.3.9).
   *
   * A caller may supply the generation as a number or as text; `sanitizeReceipt`
   * normalizes either to the canonical decimal string, so the stored shape is
   * narrower than this one.
   */
  readonly brokerGeneration?: number | string;
  /** Opaque per-boot identifier of the emitting broker process. */
  readonly bootId?: string;
}

/**
 * The metadata a stored receipt carries: the input shape with the generation
 * narrowed to §4.3.8's canonical decimal string.
 *
 * The generation is the only field whose input and stored shapes differ. Keeping
 * that difference explicit lets a caller holding the internal counter stay
 * untouched while every payload that reaches a sink, a log line or
 * `audit.events` renders the same string the SQL side renders
 * (`broker_generation::text`).
 */
export interface BrokerReceiptMetaStored
  extends Omit<BrokerReceiptMeta, 'brokerGeneration'> {
  readonly brokerGeneration?: string;
}

export interface BrokerReceipt extends BrokerReceiptMetaStored {
  readonly event: BrokerEvent;
  readonly count: number;
}

interface Sinks {
  requireWriteProbe?: boolean;
  log(receipt: BrokerReceipt): void;
  metric(receipt: BrokerReceipt): void;
  audit: AuditSinkPort<BrokerReceipt>;
  /**
   * MAJOR-4: called once per saturation episode. The production composition
   * fences write control here instead of dropping bookkeeping silently.
   */
  onSaturated?: () => void;
}

const defaultDurableTimeoutMs = 500;

/**
 * Allowed shape of a boot identifier: 1–64 characters of `[A-Za-z0-9._:-]`.
 * A `crypto.randomUUID()` passes; a bearer token, a URL, a DSN or any string
 * carrying whitespace, quotes or `=` does not, so the field cannot smuggle a
 * secret into the audit trail.
 */
const bootIdPattern = /^[A-Za-z0-9._:-]{1,64}$/u;

/**
 * Canonical decimal form of a broker generation (§4.3.8): digits only, no sign,
 * no leading zero, no exponent — the exact string PostgreSQL renders for the
 * `bigint` column, so the app payload and the SQL payload of an outcome row
 * carry the same value.
 */
const decimalDigitsPattern = /^\d+$/u;

const chatReasons = new Set(['revoked', 'audit-unavailable', 'link-unavailable', 'native-refusal', 'lost-link', 'timeout',
  'native-uncertain', 'tool', 'version', 'no-guard', 'route', 'layout', 'denied', 'busy', 'queued',
  'card', 'draft', 'recent-human', 'unsafe-screen', 'not-controller', 'deadline', 'stale', 'conflict',
  'unchanged', 'reread-required', 'control-lost', 'unproved', 'unclean']);

/**
 * Normalizes a generation to its canonical decimal string.
 *
 * A caller may hold the generation as a number or as a text DTO; both are
 * accepted so no call site has to be migrated at once, and both leave as the
 * same string. A fractional, negative, unsafe or non-numeric value yields
 * `undefined` and the field is dropped rather than rounded or coerced.
 */
export function canonicalGeneration(
  value: unknown,
): string | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value.toString(10) : undefined;
  }
  if (typeof value !== 'string' || !decimalDigitsPattern.test(value)) return undefined;
  const digits = value.replace(/^0+(?=\d)/u, '');
  const parsed = Number(digits);
  return Number.isSafeInteger(parsed) ? digits : undefined;
}

/**
 * Copies ONLY explicitly allowlisted metadata fields so no terminal bytes,
 * secrets, cookies, or raw IPs can ever reach logs, metrics, or PostgreSQL.
 */
export function sanitizeReceipt(
  event: BrokerEvent,
  count: number,
  meta?: BrokerReceiptMeta,
): BrokerReceipt {
  const clean: Record<string, unknown> = { event, count };
  const chat = event.startsWith('sx-');
  if (meta) {
    if (typeof meta.opId === 'string') clean.opId = meta.opId;
    if (event === 'revoke-request-ignored' && typeof meta.orderId === 'string' && /^[A-Za-z0-9_-]{16,64}$/u.test(meta.orderId)) {
      clean.orderId = meta.orderId;
    }
    if (meta.phase === 'intent' || meta.phase === 'outcome') clean.phase = meta.phase;
    if (meta.outcome === 'pending' || meta.outcome === 'applied' || meta.outcome === 'refused' || meta.outcome === 'uncertain') {
      clean.outcome = meta.outcome;
    }
    if (typeof meta.reason === 'string' && (!chat || chatReasons.has(meta.reason))) clean.reason = meta.reason;
    if (typeof meta.nodeId === 'string') clean.nodeId = meta.nodeId;
    if (typeof meta.sid === 'string') clean.sid = meta.sid;
    if (typeof meta.epoch === 'number' && Number.isSafeInteger(meta.epoch)) clean.epoch = meta.epoch;
    if (!chat && typeof meta.inSeq === 'number' && Number.isSafeInteger(meta.inSeq)) clean.inSeq = meta.inSeq;
    if (!chat && (meta.origin === 'user' || meta.origin === 'terminal-reply')) clean.origin = meta.origin;
    // The size of an answer would tell its decision or its option (spec 7.6): an answer row has none.
    if (!event.startsWith('sx-permission-') && !event.startsWith('sx-claude-') && typeof meta.byteCount === 'number' &&
        Number.isSafeInteger(meta.byteCount) && meta.byteCount >= 0) {
      clean.byteCount = meta.byteCount;
    }
    if (typeof meta.connectionId === 'string') clean.connectionId = meta.connectionId;
    if (event.startsWith('sx-permission-') && typeof meta.approvalSha256 === 'string' &&
        /^[0-9a-f]{64}$/u.test(meta.approvalSha256)) clean.approvalSha256 = meta.approvalSha256;
    if (!chat && typeof meta.jti === 'string') clean.jti = meta.jti;
    if (!chat && typeof meta.priorLinkResponsive === 'boolean') {
      clean.priorLinkResponsive = meta.priorLinkResponsive;
    }
    // The generation is a monotonically increasing counter. §4.3.8 wants a
    // canonical decimal string in structured audit metadata, matching the SQL
    // payload (`broker_generation::text`), so a numeric caller value is rendered
    // as a string and a string value is re-canonicalized. A fractional,
    // negative or malformed value is dropped, never rounded.
    const generation = canonicalGeneration(meta.brokerGeneration);
    if (generation !== undefined) clean.brokerGeneration = generation;
    // Opaque per-boot identifier: bounded, printable ASCII without spaces, so a
    // pasted secret (a token, a DSN, terminal bytes) has no shape to hide in.
    if (typeof meta.bootId === 'string' && bootIdPattern.test(meta.bootId)) {
      clean.bootId = meta.bootId;
    }
  }
  return Object.freeze(clean as unknown as BrokerReceipt);
}

/**
 * Bounded pending registry capacity (§4.3.5). Strictly larger than the
 * `term.in` group-commit batch bound (64) plus headroom for in-flight
 * outcomes and standalone intents: a full healthy batch flush must never
 * reach capacity on its own, so occupancy alone never fences — the fence
 * fires only when a durable write actually has to be refused at capacity
 * or an append fails/stalls.
 */
export const maxPending = 256;

/**
 * Bounded pending registry (MONDAY.md §4.3.5). The registry holds the set
 * of in-flight audit appends; the §4.3.5 states themselves (intent, outcome,
 * `reconciled-no-outcome`) live in the stored rows and the reconciler. At
 * capacity the broker refuses new mutations (the durable intent returns
 * `false`) instead of shedding any bookkeeping row — every admitted row is
 * always appended. `record()` always appends and never sheds, so with a hung
 * sink the set grows with whatever still calls `record()`; the fence
 * (failure, stall/timeout, or refusal at real capacity) stops the mutation
 * paths that produce outcomes. Saturation and an outcome-append failure
 * share one fence: write control is invalidated through `onSaturated`
 * exactly once per episode, and the episode ends only on a deliberate
 * durable probe that commits before its deadline with no intervening failure.
 */
export class BrokerAudit {
  readonly #pending = new Set<Promise<unknown>>();
  #sinks: Sinks;
  #saturated = false;
  #failures = 0;
  #missingLeaseReason?: string;

  constructor(sinks: Sinks) {
    this.#sinks = sinks;
    this.#saturated = sinks.requireWriteProbe === true;
  }

  /** `true` while the fence episode is active; new mutations are refused. */
  isSaturated(): boolean {
    return this.#saturated;
  }

  record(event: BrokerEvent, count = 1, meta?: BrokerReceiptMeta): Promise<void> {
    const receipt = sanitizeReceipt(event, count, meta);
    this.#emit(receipt);
    // MAJOR-4: never shed bookkeeping. Every admitted receipt is appended,
    // even when saturated; the fence stops new mutations instead. An async
    // append failure is treated like saturation: it sets the saturated flag
    // and fences through the same `onSaturated` transition the
    // operation-authorizer uses, so `recordOutcome`'s saturation check can
    // see it and the next mutation is refused. Occupancy alone never
    // fences: a full batch in flight on a healthy sink is designed
    // capacity, not saturation.
    const write = Promise.resolve().then(() => this.#sinks.audit.append(receipt))
      .catch(() => {
        // The same outage can prevent recording the loss. Preserve its cause
        // on the next durable probe without replaying an ambiguous INSERT.
        if (isBrokerLeaseLoss(event)) this.#missingLeaseReason = receipt.reason;
        this.#fail();
      })
      .finally(() => {
        this.#pending.delete(write);
      });
    this.#pending.add(write);
    return write;
  }

  /**
   * Write-ahead durable audit commit (S5 / Review #4).
   * Resolves `true` ONLY after `audit.append` commits within `timeoutMs` (default 500 ms).
   * Returns `false` on error or timeout so callers fail mutating operations closed.
   */
  async recordDurable(
    event: BrokerEvent,
    meta?: BrokerReceiptMeta,
    options: { readonly count?: number; readonly timeoutMs?: number } = {},
  ): Promise<boolean> {
    const probe = event === 'audit-probe';
    const receipt = sanitizeReceipt(event, options.count ?? 1, probe && this.#missingLeaseReason
      ? { ...meta, reason: this.#missingLeaseReason } : meta);
    this.#emit(receipt);
    // MAJOR-4: bounded pending registry — at REAL capacity (before
    // admitting this write) refuse the new mutation instead of appending
    // another row or shedding. The caller fails closed (no forward) and
    // the fence fires here, at the refusal point. A just-admitted write
    // never fires the fence for its own occupancy.
    const failures = this.#failures;
    if (this.#saturated && !probe) return false;
    if (this.#pending.size >= maxPending) {
      this.#fail();
      return false;
    }
    const timeoutMs = options.timeoutMs ?? defaultDurableTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      // The timer stays referenced: the race below is awaited, so
      // releasing it lets the loop drain with the caller still pending.
      // Uniform with the batch-flush and kill-deadline timers.
      void timer;
    });
    const appendTracked = Promise.resolve()
      .then(() => this.#sinks.audit.append(receipt))
      .then(() => true as const)
      .catch(() => false as const)
      .finally(() => {
        this.#pending.delete(appendTracked);
      });
    this.#pending.add(appendTracked);
    try {
      const committed = await Promise.race([appendTracked, timeout]);
      if (!committed) {
        this.#fail();
      } else if (probe) {
        if (failures !== this.#failures) return false;
        this.#missingLeaseReason = undefined;
        this.#saturated = false;
      }
      return committed;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async flush(): Promise<void> {
    await Promise.all(this.#pending);
  }

  #unavailable(): void {
    this.#emit(Object.freeze({ event: 'audit-unavailable', count: 1 }));
  }

  /** Saturation/outcome-failure fence: one `onSaturated` per episode. */
  #fence(): void {
    if (!this.#saturated) {
      this.#saturated = true;
      try { this.#sinks.onSaturated?.(); } catch { /* Telemetry must not interrupt fencing. */ }
    }
  }

  /** Telemetry + fence, shared by saturation and append failures. */
  #fail(): void {
    this.#failures++;
    this.#unavailable();
    this.#fence();
  }

  #emit(receipt: BrokerReceipt): void {
    try { this.#sinks.log(receipt); } catch { /* Telemetry must not interrupt fencing. */ }
    try { this.#sinks.metric(receipt); } catch { /* Sink errors can contain sensitive data. */ }
  }
}
