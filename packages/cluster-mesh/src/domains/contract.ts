/** `ended` is final: asking again for the same name makes a new record. */
export type DomainState = 'waiting_dns' | 'waiting_certificate' | 'active' | 'attention' | 'ended';

export type DomainProblem =
  | 'records_missing'
  | 'proof_missing'
  | 'points_elsewhere'
  | 'ipv6_points_elsewhere'
  | 'two_labels'
  | 'dns_silent'
  | 'certificate_not_allowed'
  | 'certificate_delayed'
  | 'certificate_expiring';

/** `expired`: no success in time. `lines_gone`: the DNS lines did not come back. `moved`: another account proved the name, or another label has replaced ours. */
export type DomainEndReason = 'removed' | 'target_gone' | 'expired' | 'lines_gone' | 'moved';

/** One value found in the DNS: an address, a host name, a label, or the fixed text `other value`. */
export interface DomainSeen {
  readonly name: string;
  readonly type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
  readonly value: string;
}

/** One name asked by one account. Dates are UTC ISO 8601 texts. For the host only: `accountId` is never shown. */
export interface DomainRecord {
  readonly id: string;
  /** The application and tier that asked. A name has one holder for all scopes of a store. */
  readonly scope: string;
  readonly name: string;
  readonly accountId: string;
  /** What the name shows. Only the host knows its meaning. */
  readonly target: string;
  readonly label: string;
  readonly state: DomainState;
  readonly problem: DomainProblem | null;
  readonly seen: readonly DomainSeen[];
  readonly certificateUntil: string | null;
  /** Set once, when the account proves the name, and kept as history once ended. */
  readonly provedAt: string | null;
  readonly checkedAt: string | null;
  readonly nextCheckAt: string | null;
  /**
   * In `active`: the first failed check of the present problem. In `attention`: the start of `attention`, from which
   * the 14 days run. Back to null when the lines are right. It never decides when the next check comes.
   */
  readonly problemSince: string | null;
  readonly createdAt: string;
  readonly endedAt: string | null;
  readonly endReason: DomainEndReason | null;
}

/** What one look at the DNS says. `silent`: a server did not answer, so nothing is known. */
export type DomainSight =
  | { readonly status: 'silent' }
  | {
      readonly status: 'answered';
      /**
       * Every label found for this name, without repetition. One in a CNAME to another host than ours comes with
       * this host (`d-….other.example`): it proves nothing here, and counts as the label of somebody else.
       */
      readonly labels: readonly string[];
      readonly address: 'missing' | 'elsewhere' | 'right';
      readonly ipv6Elsewhere: boolean;
      /** False when a CAA line forbids the certificate authority. */
      readonly certificateAllowed: boolean;
      readonly seen: readonly DomainSeen[];
    };

/** The DNS checks, as the register needs them. */
export interface DomainLookup {
  look(name: string): Promise<DomainSight>;
}

/** Records are never deleted. A "live" record is one that has not ended. */
export interface DomainsStore {
  /**
   * Counts the records of the account in this scope and adds this one, in one transaction and one account at a time:
   * requests made together never pass a limit. `maxDomains` counts the live records, `maxRequests` those created
   * after `since`, ended ones included. `in_the_way`: a live record has the same name and account, or the same scope and target.
   */
  insert(
    record: DomainRecord,
    limits: { readonly maxDomains: number; readonly maxRequests: number; readonly since: string },
  ): Promise<'added' | 'in_the_way' | 'limit_exceeded'>;
  get(id: string): Promise<DomainRecord | null>;
  /** The last record of each scope and name of the account: live, or ended after `endedAfter`. */
  listAccount(accountId: string, endedAfter: string): Promise<readonly DomainRecord[]>;
  /** Live records whose next check is due, oldest first. No check waits over a day: a later time comes from a wrong clock and is due. */
  listDue(scope: string, now: string, limit: number): Promise<readonly DomainRecord[]>;
  /** Live records whose account holds the name. */
  listHeld(scope: string): Promise<readonly DomainRecord[]>;
  /**
   * Writes `next` over `previous`, or answers null when the record changed meanwhile.
   * In the same transaction: when `next` is newly proved, the present holder of the name ends as `moved`.
   */
  save(previous: DomainRecord, next: DomainRecord): Promise<DomainRecord | null>;
  /** Ends the live records of a target, or only one name of one account. Answers what it ended. */
  end(
    filter: { readonly scope: string; readonly target: string; readonly only?: { readonly accountId: string; readonly name: string } },
    reason: DomainEndReason,
    now: string,
  ): Promise<readonly DomainRecord[]>;
}

export type DomainErrorCode =
  | 'invalid_domain'
  | 'domain_not_allowed'
  | 'target_has_domain'
  | 'domain_on_other_target'
  | 'limit_exceeded';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** The caller's own record in the way, for `target_has_domain` and `domain_on_other_target`. */
  readonly record: DomainRecord | null;
  constructor(code: DomainErrorCode, record: DomainRecord | null = null) {
    super(code);
    this.name = 'DomainError';
    this.code = code;
    this.record = record;
  }
}
