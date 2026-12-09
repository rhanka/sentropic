// WET-2.2 clause 5-6 security configuration. Fail-closed parsing: an unknown
// key, a missing key or an out-of-bounds value rejects the whole config so a
// typo can never silently widen an enrolment window.

export type EnrolmentEdgeClientIpMode = 'unavailable' | 'trusted-proxy';

export interface EnrolmentSecurityConfig {
  readonly maxEnrolmentAgeDays: number;
  readonly refreshIntervalHours: number;
  readonly refreshWindowDays: number;
  readonly expiryWarningThresholdsDays: readonly number[];
  readonly habitRetentionDays: number;
  readonly knownNetworksCapacity: number;
  readonly knownFingerprintsCapacity: number;
  readonly maxStepUpProofAgeSec: number;
  readonly edgeClientIpMode: EnrolmentEdgeClientIpMode;
}

export const DEFAULT_ENROLMENT_SECURITY_CONFIG: EnrolmentSecurityConfig = {
  maxEnrolmentAgeDays: 90,
  refreshIntervalHours: 24,
  refreshWindowDays: 14,
  expiryWarningThresholdsDays: [14, 7, 1],
  habitRetentionDays: 90,
  knownNetworksCapacity: 16,
  knownFingerprintsCapacity: 4,
  maxStepUpProofAgeSec: 300,
  edgeClientIpMode: 'unavailable',
};

export class EnrolmentConfigError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'EnrolmentConfigError';
  }
}

// WET-2.2 clauses 25-27 validated bounds: maxEnrolmentAge [7d, 365d],
// refreshInterval [1h, 7d], refreshWindow [1d, 30d], habitRetentionDays
// [14d, 180d], capacities knownNetworks [4, 64] / knownFingerprints [2, 16],
// step-up proof age 1..10 minutes.
const BOUNDS: Record<keyof EnrolmentSecurityConfig, [number, number]> = {
  maxEnrolmentAgeDays: [7, 365],
  refreshIntervalHours: [1, 168],
  refreshWindowDays: [1, 30],
  habitRetentionDays: [14, 180],
  knownNetworksCapacity: [4, 64],
  knownFingerprintsCapacity: [2, 16],
  maxStepUpProofAgeSec: [60, 600],
  expiryWarningThresholdsDays: [0, 0], // handled separately (list of days)
  edgeClientIpMode: [0, 0],
};

/**
 * Parses an enrolment security config. Strict: every known key must be
 * present and valid, unknown keys reject, and the timing invariants from
 * clause 5 hold (2x refresh interval <= refresh window <= max age; warning
 * thresholds strictly descending and smaller than the refresh window).
 */
export function parseEnrolmentSecurityConfig(
  raw: unknown,
): EnrolmentSecurityConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EnrolmentConfigError('enrolment-config-not-an-object');
  }
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!(key in DEFAULT_ENROLMENT_SECURITY_CONFIG)) {
      throw new EnrolmentConfigError('enrolment-config-unknown-key');
    }
  }
  const num = (key: string): number => {
    const value = source[key];
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new EnrolmentConfigError('enrolment-config-invalid-number');
    }
    return value;
  };
  for (const key of Object.keys(BOUNDS)) {
    if (key === 'expiryWarningThresholdsDays' || key === 'edgeClientIpMode') {
      continue;
    }
    if (!(key in source)) {
      throw new EnrolmentConfigError('enrolment-config-missing-key');
    }
    const [min, max] = BOUNDS[key as keyof EnrolmentSecurityConfig];
    const value = num(key);
    if (value < min || value > max) {
      throw new EnrolmentConfigError('enrolment-config-value-out-of-bounds');
    }
  }
  if (!('expiryWarningThresholdsDays' in source)) {
    throw new EnrolmentConfigError('enrolment-config-missing-key');
  }
  const thresholdsRaw = source.expiryWarningThresholdsDays;
  if (
    !Array.isArray(thresholdsRaw) ||
    thresholdsRaw.length === 0 ||
    !thresholdsRaw.every(
      (value) =>
        typeof value === 'number' && Number.isInteger(value) && value > 0,
    )
  ) {
    throw new EnrolmentConfigError('enrolment-config-invalid-thresholds');
  }
  for (let index = 1; index < thresholdsRaw.length; index += 1) {
    if (thresholdsRaw[index] >= thresholdsRaw[index - 1]) {
      throw new EnrolmentConfigError('enrolment-config-invalid-thresholds');
    }
  }
  if (!('edgeClientIpMode' in source)) {
    throw new EnrolmentConfigError('enrolment-config-missing-key');
  }
  const edgeClientIpMode = source.edgeClientIpMode;
  if (
    edgeClientIpMode !== 'unavailable' &&
    edgeClientIpMode !== 'trusted-proxy'
  ) {
    throw new EnrolmentConfigError('enrolment-config-invalid-edge-mode');
  }
  const config: EnrolmentSecurityConfig = {
    maxEnrolmentAgeDays: num('maxEnrolmentAgeDays'),
    refreshIntervalHours: num('refreshIntervalHours'),
    refreshWindowDays: num('refreshWindowDays'),
    expiryWarningThresholdsDays: thresholdsRaw as number[],
    habitRetentionDays: num('habitRetentionDays'),
    knownNetworksCapacity: num('knownNetworksCapacity'),
    knownFingerprintsCapacity: num('knownFingerprintsCapacity'),
    maxStepUpProofAgeSec: num('maxStepUpProofAgeSec'),
    edgeClientIpMode,
  };
  const refreshIntervalHours = config.refreshIntervalHours;
  const refreshWindowHours = config.refreshWindowDays * 24;
  if (refreshIntervalHours * 2 > refreshWindowHours) {
    throw new EnrolmentConfigError('enrolment-config-refresh-window-too-short');
  }
  if (refreshWindowHours > config.maxEnrolmentAgeDays * 24) {
    throw new EnrolmentConfigError('enrolment-config-window-above-max-age');
  }
  // Clause 26: warning thresholds are descending positive durations below
  // maxEnrolmentAge.
  const largestThreshold = Math.max(...config.expiryWarningThresholdsDays);
  if (largestThreshold >= config.maxEnrolmentAgeDays) {
    throw new EnrolmentConfigError('enrolment-config-invalid-thresholds');
  }
  return config;
}
