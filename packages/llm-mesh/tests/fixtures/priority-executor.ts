import type {
  AccountDirectoryPort, EligibleAccountDescriptor, GenerateResponse,
  PlannedRouteTarget, PreparedRouteAttempt, RouteFailureClassification,
  VerifiedRoutingSubject,
} from '../../src/routing-contracts.js';
import { DEFAULT_ROUTE_POLICY } from '../../src/routing-policy.js';

export const prioritySubject = (): VerifiedRoutingSubject =>
  ({ principalRef: 'user-a', ownerScopeRef: 'user-a' });

export const priorityPolicyOverride = {
  ...DEFAULT_ROUTE_POLICY,
  accountFailover: 'priority' as const,
  rotateEquivalentAccounts: true,
  stickyAccount: false,
  maxAttempts: 2,
};

export const priorityAccounts = (): EligibleAccountDescriptor[] => [
  {
    accountRef: 'acct_primary', diagnosticAccountRef: 'acct_primary',
    targetProviderId: 'gemini', transportProviderId: 'cloud-code',
    supportedModelIds: ['gemini-3.5-flash'],
    enrollmentCompletedAt: '2026-08-01T00:00:00Z', readiness: 'ready',
    revision: 'r1', priority: 100,
  },
  {
    accountRef: 'acct_secondary', diagnosticAccountRef: 'acct_secondary',
    targetProviderId: 'gemini', transportProviderId: 'cloud-code',
    supportedModelIds: ['gemini-3.5-flash'],
    enrollmentCompletedAt: '2026-08-02T00:00:00Z', readiness: 'ready',
    revision: 'r1', priority: 50,
  },
];

export const successResponse = (text: string): GenerateResponse => ({
  id: `response-${text}`, providerId: 'gemini', modelId: 'gemini-3.5-flash',
  message: { role: 'assistant', content: text }, text, toolCalls: [], finishReason: 'stop',
});

export const httpError = (status: number, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(`HTTP ${status}`), { status, ...extra });

export interface AttemptRecord {
  accountRef: string;
  source: 'prepare' | 'recover';
  outcomes: RouteFailureClassification[];
  committed: number;
  completed: number;
  cancelled: number;
  /** True once the live acquisition was released for same-account recovery. */
  deferred: boolean;
}

type Behavior = () => Promise<unknown>;
type StreamBehavior = () => AsyncIterable<unknown>;

export class ScriptedRouteDirectory implements AccountDirectoryPort {
  readonly records: AttemptRecord[] = [];
  readonly generateBehaviors = new Map<string, Behavior[]>();
  readonly streamBehaviors = new Map<string, StreamBehavior[]>();
  readonly prepareErrors = new Map<string, unknown[]>();
  readonly recoverErrors = new Map<string, unknown[]>();
  readonly refreshedDuringPrepare = new Set<string>();
  readonly wrongIdentityFor = new Set<string>();
  readonly staleRecoverRevisionFor = new Set<string>();
  readonly omitRecoverRevisionFor = new Set<string>();
  readonly sensitiveFor = new Set<string>();
  readonly releaseForRecoveryErrorsFor = new Set<string>();
  /** Model a directory enforcing one live acquisition per account. */
  refuseConcurrentAcquisition = false;
  readonly recoverCalls: string[] = [];
  recoverHook?: (accountRef: string) => void;
  prepareHook?: (accountRef: string) => void;

  constructor(readonly accounts: EligibleAccountDescriptor[] = priorityAccounts()) {}

  async listEligible(): Promise<readonly EligibleAccountDescriptor[]> {
    return this.accounts;
  }

  private shift<T>(queues: Map<string, T[]>, accountRef: string): T | undefined {
    return queues.get(accountRef)?.shift();
  }

  private makeAttempt(accountRef: string, source: 'prepare' | 'recover'): PreparedRouteAttempt {
    const record: AttemptRecord = {
      accountRef, source, outcomes: [], committed: 0, completed: 0, cancelled: 0,
      deferred: false,
    };
    this.records.push(record);
    const generate = async (): Promise<GenerateResponse> => {
      const behavior = this.shift(this.generateBehaviors, accountRef);
      if (!behavior) return successResponse(`ok-${accountRef}`);
      return (await behavior()) as GenerateResponse;
    };
    const attempt: PreparedRouteAttempt = {
      attemptRef: `attempt-${this.records.length}`,
      accountRef: this.wrongIdentityFor.has(accountRef) ? 'acct_someone_else' : accountRef,
      ...(source === 'recover' || this.refreshedDuringPrepare.has(accountRef)
        ? { authRefreshConsumed: true } : {}),
      generate: generate as PreparedRouteAttempt['generate'],
      stream: (async () => {
        const behavior = this.shift(this.streamBehaviors, accountRef);
        if (!behavior) {
          return (async function* () { yield { type: 'done', data: {} }; })();
        }
        return behavior();
      }) as PreparedRouteAttempt['stream'],
      recordOutcome: async (outcome) => { record.outcomes.push(outcome); },
      markCommitted: async () => { record.committed += 1; },
      complete: async () => { record.completed += 1; },
      releaseCancelled: async () => { record.cancelled += 1; },
    };
    const descriptor = this.accounts.find((entry) => entry.accountRef === accountRef);
    const omitRevision = source === 'recover' && this.omitRecoverRevisionFor.has(accountRef);
    if (!omitRevision) {
      Object.assign(attempt, {
        revision: source === 'recover' && this.staleRecoverRevisionFor.has(accountRef)
          ? 'r-stale' : descriptor?.revision ?? 'r1',
      });
    }
    Object.assign(attempt, {
      releaseForRecovery: async () => {
        if (this.releaseForRecoveryErrorsFor.has(accountRef)) {
          throw new Error('deferred release failed');
        }
        record.deferred = true;
        let settled = false;
        return {
          recordOutcome: async (outcome: RouteFailureClassification) => {
            if (settled) return;
            settled = true;
            record.outcomes.push(outcome);
          },
          discard: async () => {
            if (settled) return;
            settled = true;
            record.cancelled += 1;
          },
        };
      },
    });
    if (this.sensitiveFor.has(accountRef)) {
      Object.assign(attempt, {
        accessToken: 'tok-secret-123', email: 'seat@example.com',
        accountLabel: 'Primary seat', metadata: { secret: 'x' },
      });
    }
    return attempt;
  }

  async prepareAttempt(input: {
    accountRef: string; target: PlannedRouteTarget;
  }): Promise<PreparedRouteAttempt> {
    this.prepareHook?.(input.accountRef);
    const error = this.shift(this.prepareErrors, input.accountRef);
    if (error !== undefined) throw error;
    return this.makeAttempt(input.accountRef, 'prepare');
  }

  async recoverSameAccountAttempt(input: {
    accountRef: string; target: PlannedRouteTarget;
  }): Promise<PreparedRouteAttempt> {
    this.recoverCalls.push(input.accountRef);
    this.recoverHook?.(input.accountRef);
    if (this.refuseConcurrentAcquisition) {
      const live = this.records.some((entry) => entry.accountRef === input.accountRef
        && !entry.deferred
        && entry.outcomes.length + entry.completed + entry.cancelled === 0);
      if (live) throw new Error('account already has a live acquisition');
    }
    const error = this.shift(this.recoverErrors, input.accountRef);
    if (error !== undefined) throw error;
    return this.makeAttempt(input.accountRef, 'recover');
  }
}

/** Exactly one terminal finalization per prepared record (T39). */
export const terminalCount = (record: AttemptRecord): number =>
  record.outcomes.length + record.completed + record.cancelled;
