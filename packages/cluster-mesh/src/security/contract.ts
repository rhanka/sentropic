import type { SuspensionStep } from './suspension.js';

/** Why something was refused: a code, with details such as a path and a line. Never the content itself. */
export type Reason = { code: string; [detail: string]: string | number };

/** The decision and its retry guidance. An absolute `retryAt` is expressed in UTC in whole seconds. */
export type Refusal = {
  code: 'rate_limited' | 'suspended' | 'administrator_required' | 'protection_unavailable';
  reasons: Reason[];
  retryAt: string | null;
  retryAfterSeconds: number | null;
  /** For `rate_limited`: the limit that was reached. */
  limit?: { action: string; uses: number; per: 'minute' | 'hour' | 'day' };
};

/** What the next counting strike would trigger. */
export type NextSuspension = { readonly minutes: number } | { readonly administrator: true };

export type ProtectionUnavailable = Refusal & {
  readonly code: 'protection_unavailable';
  readonly retryAt: null;
  readonly retryAfterSeconds: 5;
};

export type SecurityState =
  | { readonly suspension: Refusal | undefined; readonly next: NextSuspension }
  | { readonly suspension: ProtectionUnavailable; readonly next: undefined };

export interface ActionLimits {
  readonly perMinute?: number;
  readonly perHour?: number;
  readonly perDay: number;
}

export interface SuspensionSettings {
  /** How long each step closes. After the last one, only an administrator reopens. */
  readonly stepsMinutes: readonly number[];
  /** The step is forgotten this long after the end of the last suspension. */
  readonly rememberHours: number;
}

declare const resolvedSettings: unique symbol;

/** Settings produced by resolveSecuritySettings. */
export interface SecuritySettings {
  readonly [resolvedSettings]: true;
  readonly limits: Readonly<Record<string, ActionLimits>>;
  readonly suspension: SuspensionSettings;
}

/** One bad result of an account. Dates are UTC ISO 8601 texts. */
export interface Strike {
  readonly at: string;
  readonly admittedAt: string;
  /** A report that cannot contribute to a suspension. */
  readonly trace: boolean;
  /** What was bad, in the words of the application, such as the id of a version. */
  readonly ref: string;
  readonly reasons: readonly Reason[];
  /** An administrator reopened the account during this suspension. The step stays. */
  readonly liftedAt: string | null;
  /** A false alarm: the strike counts no more, as if it had never been. */
  readonly cancelledAt: string | null;
}

export interface StoredStrike extends Strike {
  /** A store-assigned identity, in write order within an account. */
  readonly id: string;
  readonly admissionId: string;
  readonly liftedBy: string | null;
  readonly cancelledBy: string | null;
}

export type StrikeReport = Pick<StoredStrike, 'ref' | 'reasons' | 'admissionId' | 'admittedAt'>;

export interface StrikeRange {
  readonly from: StoredStrike;
  readonly through: string;
}

export interface SuspensionSnapshot {
  readonly now: string;
  readonly last: (SuspensionStep<StoredStrike> & { readonly through: string }) | undefined;
}

/** Where the uses and strikes of an account are kept. `app` separates the applications that share a store. */
export interface SecurityAccount {
  readonly app: string;
  readonly account: string;
}

/** A successful admission. The host may keep this trusted value with the action for later reporting. */
export interface Permit extends SecurityAccount {
  readonly action: string;
  readonly id: string;
  readonly admittedAt: string;
}

export type AdmissionResult = { readonly ok: true; readonly permit: Permit } | { readonly ok: false; readonly refusal: Refusal };

/** Refusal counters. Expired windows appear empty at the time of the refusal. */
export interface UsedUp {
  readonly now: string;
  readonly minuteStart: string;
  readonly minuteUsed: number;
  readonly hourStart: string;
  readonly hourUsed: number;
  readonly dayStart: string;
  readonly dayUsed: number;
}

export interface PurgeResult {
  readonly counts: number;
  readonly strikes: number;
}

export type CountResult =
  | { readonly now: string; readonly admitted: true }
  | { readonly admitted: false; readonly used: UsedUp }
  | { readonly admitted: false; readonly suspension: { readonly now: string; readonly until: string | null; readonly reasons: readonly Reason[] } };

/** The store gives the time: one clock for all copies of the application. */
export interface SecurityStore {
  /** Checks the suspension and counts one use atomically, or refuses without counting. */
  count(use: SecurityAccount & { readonly action: string }, limits: ActionLimits, settings: SuspensionSettings): Promise<CountResult>;
  /** Writes a strike at the present time. */
  addStrike(of: SecurityAccount, bad: StrikeReport, settings: SuspensionSettings): Promise<void>;
  /** The retained reports of the account, oldest first, with the present time. */
  strikes(of: SecurityAccount): Promise<{ readonly now: string; readonly strikes: readonly StoredStrike[] }>;
  /** The latest step still in force or remembered, and the last strike identity visible in that read. */
  readSuspension(of: SecurityAccount, settings: SuspensionSettings): Promise<SuspensionSnapshot>;
  /** Cancels the reports for this ref and reopens the account if this ref caused the closure. */
  cancel(of: SecurityAccount, ref: string, by: string, settings: SuspensionSettings): Promise<void>;
  /** Lifts from the strike that closed the account, through the last identity seen in the snapshot. */
  lift(of: SecurityAccount, range: StrikeRange, by: string): Promise<void>;
  /** Removes up to 1,000 expired rows per table for this application. */
  purge(app: string, settings: SuspensionSettings): Promise<PurgeResult>;
}
