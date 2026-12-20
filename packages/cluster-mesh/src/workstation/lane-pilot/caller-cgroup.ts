import { readFileSync } from 'node:fs';
import { LANE_EXIT_REFUSED, LANE_SLICE } from './types.js';

export interface PeerCredentials {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
}

/** Injectable SO_PEERCRED reader for Unix domain socket IPC callers (B5). */
export type PeerCredReader = (socket: unknown) => PeerCredentials | undefined;

export type CallerCgroupDecision =
  | { readonly ok: true; readonly callerPid: number; readonly cgroupPath: string; readonly source: 'so-peercred' | 'direct-pid' }
  | { readonly ok: false; readonly code: 'lane-nested-caller-forbidden'; readonly exitCode: typeof LANE_EXIT_REFUSED; readonly reason: string };

const refuse = (reason: string): CallerCgroupDecision => ({
  ok: false,
  code: 'lane-nested-caller-forbidden',
  exitCode: LANE_EXIT_REFUSED,
  reason,
});

/** Check whether a `/proc/<pid>/cgroup` body places the process inside `h2a-agents-lanes.slice`. */
export function isInsideLaneSlice(cgroupText: string): boolean {
  return cgroupText.split('\n').some((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    const parts = trimmed.split(':');
    const path = parts.slice(2).join(':');
    return path.split('/').includes(LANE_SLICE);
  });
}

function defaultReadCgroup(pid: number): string {
  return readFileSync(`/proc/${pid}/cgroup`, 'utf8');
}

/**
 * B5: identify caller via kernel `SO_PEERCRED` when arriving over a Unix socket (never trusting
 * a self-reported PID in that case), and refuse callers already running inside `h2a-agents-lanes.slice`.
 * Conductors running inside parent `h2a-agents.slice` are ALLOWED.
 */
export function verifyCallerCgroup(input: {
  readonly callerPid: number;
  readonly ipcSocket?: unknown;
  readonly peerCredReader?: PeerCredReader;
  readonly readCgroup?: (pid: number) => string;
  readonly expectedUid?: number;
}): CallerCgroupDecision {
  let verifiedPid = input.callerPid;
  let source: 'so-peercred' | 'direct-pid' = 'direct-pid';
  if (input.ipcSocket !== undefined) {
    const cred = input.peerCredReader?.(input.ipcSocket);
    if (!cred || !Number.isSafeInteger(cred.pid) || cred.pid <= 0) {
      return refuse('IPC caller lacks kernel-verified SO_PEERCRED credentials');
    }
    if (input.expectedUid !== undefined && cred.uid !== input.expectedUid) {
      return refuse(`IPC caller uid ${cred.uid} does not match owner uid ${input.expectedUid}`);
    }
    verifiedPid = cred.pid;
    source = 'so-peercred';
  }
  if (!Number.isSafeInteger(verifiedPid) || verifiedPid <= 0) {
    return refuse('invalid caller PID');
  }
  let cgroupText: string;
  try {
    cgroupText = (input.readCgroup ?? defaultReadCgroup)(verifiedPid);
  } catch (err) {
    return refuse(`cannot read /proc/${verifiedPid}/cgroup: ${err instanceof Error ? err.message : 'error'}`);
  }
  if (isInsideLaneSlice(cgroupText)) {
    return refuse(`nested lane launch forbidden: caller pid ${verifiedPid} is inside ${LANE_SLICE}`);
  }
  const cgroupPath = cgroupText.trim().split('\n')[0] ?? '';
  return { ok: true, callerPid: verifiedPid, cgroupPath, source };
}
