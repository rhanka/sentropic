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
