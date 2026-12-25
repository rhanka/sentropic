import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { HeadlessEngineProfile, LaneEffort, WorkstationPolicy } from './types.js';

export const DEFAULT_WORKSTATION_POLICY: WorkstationPolicy = Object.freeze({
  defaultModels: Object.freeze({ agy: 'gemini-helium-high', vibe: 'mistral-5-flash' }),
  allowedModels: Object.freeze({
    agy: Object.freeze(['gemini-helium-high']),
    vibe: Object.freeze(['mistral-5-flash']),
  }),
  gateSlots: Object.freeze({ agy: 6, vibe: 12, stp: 1 }),
  postGateSpacingMs: Object.freeze({ agy: 13_000, vibe: 0, stp: 0 }),
  maxTotalLanes: 32,
  maxConductorLanes: 8,
  maxDockerStacks: 4,
  minDiskBuildGiB: 50,
  minDiskReviewGiB: 5,
  memAvailableFloorGiB: 8,
  psiSomeAvg10Max: 10,
  dockerApprovedRepos: Object.freeze([]),
  dlpMasks: Object.freeze([]),
  homeAllowlist: Object.freeze(['.local/share/uv']),
});

const MODEL_ALIASES: Readonly<Record<keyof WorkstationPolicy['defaultModels'], Readonly<Record<string, string>>>> = {
  agy: { helium: 'gemini-helium-high', 'gemini-helium': 'gemini-helium-high', 'gemini-helium-high': 'gemini-helium-high' },
  vibe: { 'mistral-flash': 'mistral-5-flash', 'mistral-5-flash': 'mistral-5-flash' },
};

const VALID_EFFORTS = new Set<LaneEffort>(['low', 'medium', 'high', 'xhigh', 'max']);

export function resolvePolicyPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const xdg = env['XDG_CONFIG_HOME'];
  const base = xdg && isAbsolute(xdg) ? xdg : join(env['HOME'] || homedir(), '.config');
  return join(base, 'sentropic', 'cluster-mesh', 'workstation.json');
}

export function resolveStateDir(
  policy: WorkstationPolicy,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (policy.stateDir && isAbsolute(policy.stateDir)) return resolve(policy.stateDir);
  const xdg = env['XDG_STATE_HOME'];
  const base = xdg && isAbsolute(xdg) ? xdg : join(env['HOME'] || homedir(), '.local', 'state');
  return join(base, 'sentropic', 'lane-pilot');
}

export type ModelResolution =
  | { readonly ok: true; readonly model: string; readonly effort?: LaneEffort }
  | { readonly ok: false; readonly code: 'lane-model-not-allowed'; readonly reason: string };

export function resolveLaneModel(
  policy: WorkstationPolicy,
  profile: HeadlessEngineProfile,
  requested?: string,
  effort?: LaneEffort,
): ModelResolution {
  // The supervisor checks availability against stp's exact live catalogue under the gate.
  if (profile === 'stp') return typeof requested === 'string' && /^[\w.:/-]{1,128}$/.test(requested) && !effort
    ? { ok: true, model: requested }
    : { ok: false, code: 'lane-model-not-allowed', reason: 'stp requires an exact model and no effort override' };
  const raw = (requested?.trim() || policy.defaultModels[profile]).toLowerCase();
  const canonical = MODEL_ALIASES[profile][raw] ?? raw;
  if (!policy.allowedModels[profile].includes(canonical)) {
    return {
      ok: false,
      code: 'lane-model-not-allowed',
      reason: `model '${raw}' is not allowed for profile '${profile}'`,
    };
  }
  if (effort !== undefined && !VALID_EFFORTS.has(effort)) {
    return { ok: false, code: 'lane-model-not-allowed', reason: `effort '${effort}' is invalid` };
  }
  return { ok: true, model: canonical, ...(effort !== undefined ? { effort } : {}) };
}

export type PolicyLoadResult =
  | { readonly ok: true; readonly policy: WorkstationPolicy; readonly source: 'default' | string }
  | { readonly ok: false; readonly code: 'lane-cage-unavailable'; readonly reason: string };

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0);
}

/** Load optional owner-only (0600, no symlink) workstation policy; returns safe defaults when absent. */
export function loadWorkstationPolicy(opts: {
  readonly path?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ownerUid?: number;
} = {}): PolicyLoadResult {
  const path = opts.path ?? resolvePolicyPath(opts.env);
  const expectedUid = opts.ownerUid ?? process.getuid?.();
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: true, policy: DEFAULT_WORKSTATION_POLICY, source: 'default' };
    return { ok: false, code: 'lane-cage-unavailable', reason: `cannot open workstation policy ${path}: ${code ?? 'error'}` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (expectedUid !== undefined && st.uid !== expectedUid) || (st.mode & 0o077) !== 0) {
      return { ok: false, code: 'lane-cage-unavailable', reason: `workstation policy ${path} must be owner-only mode 0600` };
    }
    const parsed = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'lane-cage-unavailable', reason: `workstation policy ${path} must be a JSON object` };
    }
    const policy: WorkstationPolicy = {
      ...DEFAULT_WORKSTATION_POLICY,
      ...(typeof parsed['ownerName'] === 'string' ? { ownerName: parsed['ownerName'] } : {}),
      ...(typeof parsed['ownerEmail'] === 'string' ? { ownerEmail: parsed['ownerEmail'] } : {}),
      ...(typeof parsed['stateDir'] === 'string' && isAbsolute(parsed['stateDir']) ? { stateDir: parsed['stateDir'] } : {}),
      dockerApprovedRepos: isStringArray(parsed['dockerApprovedRepos']) ? parsed['dockerApprovedRepos'].map((p) => resolve(p)) : [],
      dlpMasks: isStringArray(parsed['dlpMasks']) ? parsed['dlpMasks'] : [],
      homeAllowlist: isStringArray(parsed['homeAllowlist'])
        ? parsed['homeAllowlist']
        : DEFAULT_WORKSTATION_POLICY.homeAllowlist,
    };
    return { ok: true, policy, source: path };
  } catch (err) {
    return { ok: false, code: 'lane-cage-unavailable', reason: `invalid workstation policy ${path}: ${err instanceof Error ? err.message : 'parse error'}` };
  } finally {
    closeSync(fd);
  }
}

export function isDockerApprovedForRepo(policy: WorkstationPolicy, canonicalRepoRoot: string): string | undefined {
  const normalized = resolve(canonicalRepoRoot);
  return policy.dockerApprovedRepos.includes(normalized) ? `workstation-policy:${normalized}` : undefined;
}
