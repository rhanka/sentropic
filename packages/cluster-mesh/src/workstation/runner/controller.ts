/**
 * Consent-scoped (V8b) and record-driven (V8a) runner controller.
 *
 * Starts the remote link ONLY when:
 * 1. Remote control is enabled (not killed by env/flag),
 * 2. The enrolment record status is `'active'` (V8a), and
 * 3. At least one session holds active human share consent (V8b).
 *
 * Tears down immediately when active share count drops to zero, enrolment
 * status becomes non-active (`revoked`, `expired`, `unknown`, `suspended`),
 * or remote control is killed.
 */

export type EnrolmentLifecycleState =
  | 'active'
  | 'pending'
  | 'revoked'
  | 'expired'
  | 'suspended'
  | 'unknown';

export type RunnerStopReason =
  | 'no-active-shares'
  | 'enrolment-not-active'
  | 'remote-control-disabled'
  | 'manual-stop';

export interface RunnerStateSnapshot {
  readonly running: boolean;
  readonly activeShareCount: number;
  readonly enrolmentStatus: EnrolmentLifecycleState;
  readonly remoteControlEnabled: boolean;
  readonly lastReason?: RunnerStopReason;
}

export interface RunnerControllerOptions {
  readonly startLink: () => Promise<void> | void;
  readonly stopLink: (reason: RunnerStopReason) => Promise<void> | void;
  readonly initialEnrolmentStatus?: EnrolmentLifecycleState;
  readonly initialRemoteControlEnabled?: boolean;
}

export interface RunnerController {
  state(): RunnerStateSnapshot;
  setShareActive(sid: string, active: boolean): Promise<RunnerStateSnapshot>;
  setEnrolmentStatus(status: EnrolmentLifecycleState): Promise<RunnerStateSnapshot>;
  setRemoteControlEnabled(enabled: boolean): Promise<RunnerStateSnapshot>;
  stop(): Promise<RunnerStateSnapshot>;
}

export function createConsentScopedRunnerController(
  options: RunnerControllerOptions,
): RunnerController {
  const activeShares = new Set<string>();
  let enrolmentStatus: EnrolmentLifecycleState = options.initialEnrolmentStatus ?? 'unknown';
  let remoteControlEnabled = options.initialRemoteControlEnabled ?? true;
  let running = false;
  let lastReason: RunnerStopReason | undefined;

  const snapshot = (): RunnerStateSnapshot => ({
    running,
    activeShareCount: activeShares.size,
    enrolmentStatus,
    remoteControlEnabled,
    ...(lastReason ? { lastReason } : {}),
  });

  const stopReason = (): RunnerStopReason | null => {
    if (!remoteControlEnabled) return 'remote-control-disabled';
    if (enrolmentStatus !== 'active') return 'enrolment-not-active';
    if (activeShares.size === 0) return 'no-active-shares';
    return null;
  };

  const reconcile = async (): Promise<RunnerStateSnapshot> => {
    const reason = stopReason();
    if (reason !== null) {
      if (running) {
        running = false;
        lastReason = reason;
        await options.stopLink(reason);
      } else {
        lastReason = reason;
      }
      return snapshot();
    }
    if (!running) {
      running = true;
      lastReason = undefined;
      await options.startLink();
    }
    return snapshot();
  };

  return {
    state: snapshot,
    setShareActive: async (sid, active) => {
      if (active) activeShares.add(sid);
      else activeShares.delete(sid);
      return reconcile();
    },
    setEnrolmentStatus: async (status) => {
      enrolmentStatus = status;
      return reconcile();
    },
    setRemoteControlEnabled: async (enabled) => {
      remoteControlEnabled = enabled;
      return reconcile();
    },
    stop: async () => {
      activeShares.clear();
      if (running) {
        running = false;
        lastReason = 'manual-stop';
        await options.stopLink('manual-stop');
      } else {
        lastReason = 'manual-stop';
      }
      return snapshot();
    },
  };
}
