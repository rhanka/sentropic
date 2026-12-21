import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isDockerApprovedForRepo } from './policy.js';
import type { WorkstationPolicy } from './types.js';

/** Strict cage env allowlist (B1/B3/M2): strips runtime sockets, display, dbus, docker, and tokens. */
export const LANE_CAGE_ENV_ALLOW = [
  'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'PATH', 'SHELL', 'TERM',
] as const;

const SECRET_ENV_RE = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|AUTH|SESSION|COOKIE|DOCKER|GITHUB|^GH_|^DBUS_|^WAYLAND_|^DISPLAY$|^XDG_RUNTIME_DIR$|^SSH_|^GPG_/i;

export const SYSTEMD_RESOLVE_DIR = '/run/systemd/resolve';
export const DEFAULT_DOCKER_SOCKETS = ['/run/docker.sock', '/run/kiri/docker.sock'] as const;

export interface CageSocketFacts {
  readonly exists?: (path: string) => boolean;
  readonly isSymlink?: (path: string) => boolean;
}

export interface CageSocketResult {
  readonly ok: true;
  readonly bwrapArgs: readonly string[];
  readonly env: Record<string, string>;
  readonly allowDocker: boolean;
  readonly dockerApproval?: string;
  readonly networkMode: 'shared-loopback-deferred-m1';
}

export type CageSocketDecision =
  | CageSocketResult
  | { readonly ok: false; readonly code: 'lane-docker-not-approved'; readonly reason: string };

/** Build scrubbed env from strict allowlist; never carries host sockets, display, docker, or secrets. */
export function buildScrubbedCageEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  additions: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of LANE_CAGE_ENV_ALLOW) {
    const val = hostEnv[key];
    if (typeof val === 'string' && val.length > 0 && !SECRET_ENV_RE.test(key)) out[key] = val;
  }
  for (const [key, val] of Object.entries(additions)) {
    if (typeof val === 'string' && val.length > 0) out[key] = val;
  }
  out['TMPDIR'] = '/tmp';
  out['TMP'] = '/tmp';
  out['TEMP'] = '/tmp';
  return out;
}

/**
 * B1 + M2: compile bwrap namespace, `/dev`, and `/run` socket isolation args.
 * Uses `--tmpfs /run` (closing snapd, systemd io.*, polkit agent-helper, cups, dbus, docker, /run/user),
 * re-binds `/run/systemd/resolve` RO for DNS, and uses `--dev /dev` (no host /dev/video*, /dev/snd/*, /dev/shm).
 * M1 note: TCP loopback remains shared until PR-3 egress relay per owner decision (20/12).
 */
export function compileCageSocketArgs(input: {
  readonly policy: WorkstationPolicy;
  readonly authorizedRepoRoot: string;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly allowDocker?: boolean;
  readonly dockerSocketPath?: string;
  readonly envAdditions?: Readonly<Record<string, string>>;
  readonly facts?: CageSocketFacts;
}): CageSocketDecision {
  const exists = input.facts?.exists ?? existsSync;
  const isSymlink = input.facts?.isSymlink ?? ((p: string) => {
    try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
  });

  let allowDocker = false;
  let dockerApproval: string | undefined;
  let dockerBind: string | undefined;
  if (input.allowDocker) {
    dockerApproval = isDockerApprovedForRepo(input.policy, input.authorizedRepoRoot);
    if (!dockerApproval) {
      return {
        ok: false,
        code: 'lane-docker-not-approved',
        reason: `allowDocker requested for unapproved repo ${input.authorizedRepoRoot}`,
      };
    }
    const candidate = input.dockerSocketPath && isAbsolute(input.dockerSocketPath)
      ? input.dockerSocketPath
      : DEFAULT_DOCKER_SOCKETS.find((sock) => exists(sock));
    if (candidate && exists(candidate)) {
      allowDocker = true;
      dockerBind = candidate;
    }
  }

  const args: string[] = [
    '--unshare-pid',
    '--unshare-ipc',
    '--die-with-parent',
    '--new-session',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/run',
  ];
  if (exists('/var/run') && !isSymlink('/var/run')) {
    args.push('--tmpfs', '/var/run');
  }
  if (exists(SYSTEMD_RESOLVE_DIR)) {
    args.push('--ro-bind', SYSTEMD_RESOLVE_DIR, SYSTEMD_RESOLVE_DIR);
  }
  if (allowDocker && dockerBind) {
    args.push('--bind', dockerBind, dockerBind);
  }
  const env = buildScrubbedCageEnv(input.hostEnv, {
    ...(input.envAdditions ?? {}),
    ...(allowDocker && dockerBind ? { DOCKER_HOST: `unix://${dockerBind}` } : {}),
  });
  return {
    ok: true,
    bwrapArgs: args,
    env,
    allowDocker,
    ...(dockerApproval ? { dockerApproval } : {}),
    networkMode: 'shared-loopback-deferred-m1',
  };
}
