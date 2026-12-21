/**
 * Cross-platform OS process birth and boot identity reader for Remote V6 15b-2
 * run proofs. Supports Linux `/proc` and macOS `sysctl`/`ps` behind injectable
 * ports so every parser and failure branch is deterministically unit-tested.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';

export interface OsProcessEvidence {
  readonly bootId: string;
  readonly pidNamespace: string;
  readonly pid: number;
  readonly startTime: number;
  readonly argv?: readonly string[];
}

export type OsEvidenceResult =
  | { readonly ok: true; readonly evidence: OsProcessEvidence }
  | { readonly ok: false; readonly reason: 'unsupported-platform' | 'malformed-evidence' | 'process-unavailable' };

export interface OsEvidencePorts {
  readonly platform: NodeJS.Platform;
  readonly readText: (path: string) => string;
  readonly readBytes: (path: string) => Buffer;
  readonly readLink: (path: string) => string;
  readonly execFile: (cmd: string, args: readonly string[]) => string;
}

const NS_LINK_RE = /^pid:\[([1-9]\d*)\]$/;
const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

const defaultPorts: OsEvidencePorts = {
  platform: process.platform,
  readText: (path) => readFileSync(path, 'utf8'),
  readBytes: (path) => readFileSync(path),
  readLink: (path) => readlinkSync(path),
  execFile: (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
};

/**
 * Parses field 22 (starttime in clock ticks since boot) from `/proc/<pid>/stat`,
 * handling comm names containing spaces and parentheses via `lastIndexOf(')')`.
 */
export function parseLinuxProcStatStartTime(statText: string): number | null {
  const closeParen = statText.lastIndexOf(')');
  if (closeParen < 0) return null;
  const afterComm = statText.slice(closeParen + 1).trim();
  const fields = afterComm.split(/\s+/);
  // fields[0] is field 3 (state); field 22 (starttime) is index 19.
  const startRaw = fields[19];
  if (!startRaw || !POSITIVE_INT_RE.test(startRaw)) return null;
  const value = Number(startRaw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function parseLinuxPidNamespace(linkTarget: string): string | null {
  const match = NS_LINK_RE.exec(linkTarget.trim());
  return match ? match[1]! : null;
}

export function parseLinuxCmdline(raw: Buffer): readonly string[] | null {
  if (raw.length === 0 || raw.at(-1) !== 0) return null;
  return raw.toString('utf8').split('\0').slice(0, -1);
}

/**
 * Parses `sysctl -n kern.boottime` output (`{ sec = 1700000000, usec = 0 } ...`)
 * or `ps -o lstart= -p <pid>` epoch conversion inputs.
 */
export function parseMacOsBootSessionUuid(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  return BOOT_ID_RE.test(trimmed) ? trimmed : null;
}

export function parseMacOsPsStartEpochSec(lstartOutput: string): number | null {
  const trimmed = lstartOutput.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const sec = Math.floor(ms / 1000);
  return Number.isSafeInteger(sec) && sec > 0 ? sec : null;
}

export function readLinuxOsProcessEvidence(
  pid: number,
  ports: Pick<OsEvidencePorts, 'readText' | 'readBytes' | 'readLink'> = defaultPorts,
): OsEvidenceResult {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, reason: 'malformed-evidence' };
  try {
    const bootId = ports.readText('/proc/sys/kernel/random/boot_id').trim().toLowerCase();
    if (!BOOT_ID_RE.test(bootId)) return { ok: false, reason: 'malformed-evidence' };
    const selfNs = parseLinuxPidNamespace(ports.readLink('/proc/self/ns/pid'));
    const procNs = parseLinuxPidNamespace(ports.readLink(`/proc/${pid}/ns/pid`));
    if (!selfNs || !procNs || selfNs !== procNs) return { ok: false, reason: 'malformed-evidence' };
    const startTime = parseLinuxProcStatStartTime(ports.readText(`/proc/${pid}/stat`));
    if (startTime === null) return { ok: false, reason: 'malformed-evidence' };
    const argv = parseLinuxCmdline(ports.readBytes(`/proc/${pid}/cmdline`)) ?? undefined;
    return { ok: true, evidence: { bootId, pidNamespace: procNs, pid, startTime, ...(argv ? { argv } : {}) } };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ESRCH') return { ok: false, reason: 'process-unavailable' };
    return { ok: false, reason: 'malformed-evidence' };
  }
}

export function readMacOsProcessEvidence(
  pid: number,
  ports: Pick<OsEvidencePorts, 'execFile'> = defaultPorts,
): OsEvidenceResult {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, reason: 'malformed-evidence' };
  try {
    const bootId = parseMacOsBootSessionUuid(ports.execFile('sysctl', ['-n', 'kern.bootsessionuuid']));
    if (!bootId) return { ok: false, reason: 'malformed-evidence' };
    const startTime = parseMacOsPsStartEpochSec(ports.execFile('ps', ['-o', 'lstart=', '-p', String(pid)]));
    if (startTime === null) return { ok: false, reason: 'process-unavailable' };
    const argsLine = ports.execFile('ps', ['-o', 'command=', '-p', String(pid)]).trim();
    const argv = argsLine ? argsLine.split(/\s+/) : undefined;
    return {
      ok: true,
      evidence: { bootId, pidNamespace: 'darwin-root', pid, startTime, ...(argv ? { argv } : {}) },
    };
  } catch {
    return { ok: false, reason: 'process-unavailable' };
  }
}

export function readOsProcessEvidence(
  pid: number,
  ports: OsEvidencePorts = defaultPorts,
): OsEvidenceResult {
  if (ports.platform === 'linux') return readLinuxOsProcessEvidence(pid, ports);
  if (ports.platform === 'darwin') return readMacOsProcessEvidence(pid, ports);
  return { ok: false, reason: 'unsupported-platform' };
}
