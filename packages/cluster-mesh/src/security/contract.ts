/** Why something was refused: a code, with details such as a path and a line. Never the content itself. */
export type Reason = { code: string; [detail: string]: string | number };

/** What the caller is told. `retryAt` is a UTC time in whole seconds, null when only an administrator can reopen. */
export type Refusal = {
  code: 'rate_limited' | 'suspended' | 'administrator_required';
  reasons: Reason[];
  retryAt: string | null;
  retryAfterSeconds: number | null;
  /** For `rate_limited`: the limit that was reached. */
  limit?: { action: string; uses: number; per: 'minute' | 'day' };
};

export interface ActionLimits {
  readonly perMinute: number;
  readonly perDay: number;
}

export interface SuspensionSettings {
  /** How long each step closes. After the last one, only an administrator reopens. */
  readonly stepsMinutes: readonly number[];
  /** The step is forgotten this long after the end of the last suspension. */
  readonly rememberHours: number;
}

export interface SecuritySettings {
  readonly limits: Readonly<Record<string, ActionLimits>>;
  readonly suspension: SuspensionSettings;
}

/** One bad result of an account. Dates are UTC ISO 8601 texts. */
export interface Strike {
  readonly at: string;
  /** What was bad, in the words of the application, such as the id of a version. */
  readonly ref: string;
  readonly reasons: readonly Reason[];
  /** An administrator reopened the account during this suspension. The step stays. */
  readonly liftedAt: string | null;
  /** A false alarm: the strike counts no more, as if it had never been. */
  readonly cancelledAt: string | null;
}
