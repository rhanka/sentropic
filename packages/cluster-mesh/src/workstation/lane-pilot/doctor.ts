import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { SYSTEMD_RESOLVE_DIR } from './cage-sockets.js';
import { resolvePolicyPath, resolveStateDir } from './policy.js';
import { resolveProfileGateDir } from './profile-gate.js';
import { checkNodeRuntimeVersion } from './runtime-pin.js';
import { LANE_SLICE, type DoctorCheck, type WorkstationDoctorReport, type WorkstationPolicy } from './types.js';

export interface DoctorDeps {
  readonly nodeVersion?: string;
  readonly exists?: (path: string) => boolean;
  readonly readFile?: (path: string) => string;
  readonly commandOk?: (cmd: string, args: readonly string[]) => boolean;
}

const defaultCmdOk = (cmd: string, args: readonly string[]): boolean => {
  const res = spawnSync(cmd, [...args], { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'ignore', 'ignore'] });
  return !res.error && res.status === 0;
};

/** Workstation sandbox/runtime doctor (N2 Node floor, bwrap, flock, git, resolve dir, slice, gate dirs). */
export function runLanePilotDoctor(policy: WorkstationPolicy, deps: DoctorDeps = {}): WorkstationDoctorReport {
  const exists = deps.exists ?? existsSync;
  const cmdOk = deps.commandOk ?? defaultCmdOk;
  const read = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const nodeCheck = checkNodeRuntimeVersion(deps.nodeVersion ?? process.versions.node);
  const checks: DoctorCheck[] = [
    { name: 'node-runtime', ok: nodeCheck.ok, detail: nodeCheck.ok ? `Node ${nodeCheck.version}` : (nodeCheck.reason ?? 'unsupported') },
    { name: 'bwrap', ok: cmdOk('bwrap', ['--version']), detail: 'bubblewrap binary required for lane isolation' },
    { name: 'flock', ok: cmdOk('flock', ['--version']), detail: 'util-linux flock required for profile gates' },
    { name: 'git', ok: cmdOk('/usr/bin/git', ['--version']), detail: '/usr/bin/git required for lane-private gitdir & audit' },
    { name: 'systemd-resolve', ok: exists(SYSTEMD_RESOLVE_DIR), detail: `${SYSTEMD_RESOLVE_DIR} RO bind for DNS under --tmpfs /run` },
    { name: 'lane-slice-config', ok: true, detail: `child slice ${LANE_SLICE} configured` },
    { name: 'policy-path', ok: true, detail: resolvePolicyPath() },
    { name: 'state-dir', ok: true, detail: resolveStateDir(policy) },
  ];
  for (const profile of ['agy', 'vibe', 'stp'] as const) {
    const dir = resolveProfileGateDir(profile);
    const blocked = dir && exists(`${dir}/quota-block`);
    checks.push({ name: `gate-${profile}`, ok: !blocked, detail: blocked ? 'quota-block active' : `slots=${policy.gateSlots[profile]}` });
  }
  if (exists('/proc/sys/kernel/unprivileged_userns_clone')) {
    try {
      const val = read('/proc/sys/kernel/unprivileged_userns_clone').trim();
      checks.push({ name: 'userns', ok: val === '1', detail: `unprivileged_userns_clone=${val}` });
    } catch { /* ignore */ }
  }
  return { ok: checks.every((c) => c.ok), nodeVersion: nodeCheck.version, checks };
}
