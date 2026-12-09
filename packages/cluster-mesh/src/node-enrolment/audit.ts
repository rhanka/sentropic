// Append-only enrolment audit port (WET-2.2 clause 18, §8.6). The sink is
// owned by the deploying app (a dedicated audit writer outside the app
// database role); RM-E only appends. Row shape is pinned by clause 27:
// anomaly rows carry signalCodes/action/networkSignalsMode (proven-custody
// rows additionally exactly linkGenerations[]) and NEVER asn, country, a raw
// IP or key material — the port strips any such field defensively.

export interface EnrolmentAuditEvent {
  readonly kind: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef?: string;
  readonly instanceId?: string;
  readonly nodeId?: string;
  readonly fingerprint?: string;
  readonly actor?: string;
  readonly code?: string;
  readonly action?: string;
  readonly signalCodes?: readonly string[];
  readonly networkSignalsMode?: string;
  readonly linkGenerations?: readonly number[];
  readonly jti?: string;
  readonly thresholdDays?: number;
  readonly keyRotated?: boolean;
  readonly habitCarriedOver?: boolean;
  readonly previousEnrolmentRef?: string;
}

export interface EnrolmentAuditPort {
  append(event: EnrolmentAuditEvent): Promise<void>;
}

export class EnrolmentAuditError extends Error {
  readonly code = 'audit-unavailable';
  constructor(cause?: unknown) {
    super('audit-unavailable');
    this.name = 'EnrolmentAuditError';
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/** Removes any coarse-location or key field before the row reaches the sink. */
export function sanitizeAuditEvent(event: EnrolmentAuditEvent): EnrolmentAuditEvent {
  const copy: Record<string, unknown> = { ...event };
  delete copy.asn;
  delete copy.country;
  delete copy.ip;
  delete copy.publicKey;
  delete copy.privateKey;
  return copy as unknown as EnrolmentAuditEvent;
}

/** In-memory sink for tests and local composition; not a production sink. */
export function createMemoryAuditPort(): EnrolmentAuditPort & {
  readonly events: EnrolmentAuditEvent[];
} {
  const events: EnrolmentAuditEvent[] = [];
  return {
    events,
    async append(event) {
      events.push(sanitizeAuditEvent(event));
    },
  };
}
