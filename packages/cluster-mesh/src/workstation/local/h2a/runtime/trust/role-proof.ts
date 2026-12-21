/**
 * Conductor-role proof (#913 §1, core side): proves a caller IS the live main-root
 * conductor of its clone. Key possession and session ownership stay injected.
 */
import type { H2ASession } from "../../session.js";
import { dirname } from "node:path";
import { conductorFor } from "../governance/conductor.js";
import { hasCloserConductor } from "../governance/vibe-delegation.js";
import { observeProcess } from "../handover/admission.js";
import { readBootId } from "../handover/proc-identity.js";
import { canonicalAddress } from "../local-files/paths.js";
import { hasLivePresenceOwner, listPresence, localSessionOwner } from "../local-files/presence.js";
import { readTrustMachineId, resolveLocalRepoBinding, type LocalRepoBinding } from "../onboarding-core.js";
import { mainRootMessage } from "./main-root-message.js";
import { isOsTemporaryPath } from "../path-safety.js";

export type ConductorRoleProofCode = "trust-caller-subagent-forbidden" | "trust-caller-unverified" | "trust-presence-not-live" | "trust-presence-unproven" | "trust-presence-duplicate" | "trust-not-main-root" | "trust-not-conductor";
export type ConductorIncarnation = { instance: string; sessionId: string; bootId?: string; pid?: number; startTime?: number; nativePtySession?: string; cliPid?: number };
export type ConductorRoleProofResult =
  | { ok: true; incarnation: ConductorIncarnation; binding: LocalRepoBinding; presence: H2ASession }
  | { ok: false; code: ConductorRoleProofCode; message: string };
export interface ConductorRoleProofInput {
  readonly root: string; readonly instance: string; readonly channel: "mcp" | "cli";
  readonly sessionId?: string; readonly env?: Readonly<Record<string, string | undefined>>; readonly now?: number;
  readonly bootId?: string | null; readonly bootTimeMs?: number | null; readonly machineId?: string;
  readonly observeProcess?: (pid: number) => { startTime?: number }; readonly ownsSession?: (session: H2ASession) => boolean;
  readonly proveLocalKey?: (presence: H2ASession) => boolean;
}
const fail = (code: ConductorRoleProofCode, message: string): ConductorRoleProofResult => ({ ok: false, code, message });
/** #1135: a detached `h2a resume` is background by design (D2); name the supported remedy. */
export const BACKGROUND_REMEDY = "a detached `h2a resume` relaunches as background; relaunch from an operator terminal with `h2a resume <name> --attach` (add `--claude <conv>` when resuming a Claude conversation)";
export const CHILD_MARKERS = ["H2A_JOB_ID", "REMOTE_JOB_ID", "CLAUDE_CODE_CHILD_SESSION", "H2A_SUBAGENT"] as const;
const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function verifyConductorRoleProofSync(input: ConductorRoleProofInput): ConductorRoleProofResult {
  const env = input.env ?? process.env;
  if (!input.instance) return fail("trust-caller-unverified", "missing instance");
  if (input.instance.includes("~")) return fail("trust-caller-subagent-forbidden", "subagent callers cannot prove the conductor role");
  if (env.H2A_SESSION_CLASS === "background") return fail("trust-caller-subagent-forbidden", `background callers cannot prove the conductor role; ${BACKGROUND_REMEDY}`);
  const child = CHILD_MARKERS.find((k) => env[k]?.trim()); if (child) return fail("trust-caller-subagent-forbidden", `${child} marks a child/background session`);
  if (input.channel === "cli") {
    const insideSession = env.H2A_SESSION_CLASS?.trim() || env.H2A_NATIVE_TERMINAL === "1" || env.H2A_NATIVE_PTY_SESSION?.trim() || env.H2A_SESSION_TOKEN?.trim();
    if (!insideSession) return fail("trust-caller-unverified", "CLI role proof requires an h2a session environment");
    if (canonicalAddress(env.H2A_INSTANCE ?? "") !== canonicalAddress(input.instance)) return fail("trust-caller-unverified", "H2A_INSTANCE does not match the claimed instance");
  } else if (!input.sessionId) return fail("trust-caller-unverified", "MCP role proof requires the caller sessionId");
  if (isOsTemporaryPath(input.root)) return fail("trust-presence-unproven", "refusing a store root under a temporary directory");
  const epoch = { ...(input.bootId !== undefined ? { bootId: input.bootId } : {}), ...(input.bootTimeMs !== undefined ? { bootTimeMs: input.bootTimeMs } : {}) };
  const now = input.now ?? Date.now();
  const fresh = listPresence(input.root, { sweep: false, expiryMs: 90_000, now, ...epoch });
  const matches = fresh.filter((s) => s.mirroredAt === undefined && canonicalAddress(s.instance) === canonicalAddress(input.instance) && s.state !== "closed" && s.state !== "expired" && Date.parse(s.heartbeatAt) <= now);
  if (matches.length !== 1) return fail("trust-presence-not-live", `expected exactly one live presence, found ${matches.length}`);
  const presence = matches[0]!;
  if (input.channel === "mcp" && input.sessionId !== presence.sessionId) return fail("trust-caller-unverified", "caller sessionId does not match the live presence");
  if (input.channel === "cli") {
    const owns = input.ownsSession ?? localSessionOwner(env);
    if (!owns(presence)) return fail("trust-caller-unverified", "no unique locally-owned presence matches this caller");
    if (!input.proveLocalKey?.(presence)) return fail("trust-caller-unverified", "local key possession not proven");
  }
  if (process.platform === "linux" && !(Number.isSafeInteger(presence.pid) && presence.pid! > 0 && Number.isSafeInteger(presence.startTime) && presence.startTime! >= 0 && typeof presence.bootId === "string" && BOOT_ID_RE.test(presence.bootId))) return fail("trust-presence-unproven", "Linux presence lacks pid/startTime/bootId proof");
  if (process.platform === "linux" && (input.bootId ?? readBootId()) !== presence.bootId) return fail("trust-presence-unproven", "presence bootId is not this boot's kernel boot id");
  if (presence.pid !== undefined && presence.startTime !== undefined && (input.observeProcess ?? observeProcess)(presence.pid).startTime !== presence.startTime) return fail("trust-presence-not-live", "presence pid was recycled or its owner is gone");
  if (!hasLivePresenceOwner(presence, epoch)) return fail("trust-presence-not-live", "presence owner process is not live");
  const wsPath = presence.workspace?.path, wsId = presence.workspace?.id;
  if (!wsPath || !wsId) return fail("trust-not-main-root", mainRootMessage("presence carries no workspace", env, wsPath));
  const machineId = input.machineId ?? readTrustMachineId();
  if (!machineId) return fail("trust-presence-unproven", "machine id unavailable");
  const binding = resolveLocalRepoBinding(wsPath, machineId, env);
  if (!binding) return fail("trust-not-main-root", mainRootMessage("presence workspace is not a bound git repository", env, wsPath));
  if (binding.isLinkedWorktree || binding.targetReal !== binding.repoMainRoot || canonicalAddress(wsId) !== canonicalAddress(binding.workspaceId)) return fail("trust-not-main-root", mainRootMessage("presence is not at the repository main root", env, wsPath, binding));
  const name = presence.name?.trim();
  const twin = name && fresh.find((s) => s.sessionId !== presence.sessionId && s.mirroredAt === undefined && s.name?.trim() === name && s.workspace?.path !== undefined && resolveLocalRepoBinding(s.workspace.path, machineId, env)?.gitCommonDir === binding.gitCommonDir);
  if (twin) return fail("trust-presence-duplicate", `duplicate live presence name: ${name}`);
  const resolution = conductorFor({ root: input.root, workspaceId: binding.workspaceId, gitCommonDir: binding.gitCommonDir, now, ...epoch });
  if (resolution.assurance === "operator-grant" || resolution.assurance === "legacy-claim" || resolution.providerVerified === false) {
    return fail("trust-not-conductor", `${resolution.assurance === "legacy-claim" ? "legacy-claim" : "operator-granted"} conductor seats cannot authorize h2a_trust; a provider-verified claim is required`);
  }
  if (resolution.claimedBy === null || resolution.conductor === null || canonicalAddress(resolution.conductor) !== canonicalAddress(input.instance)) return fail("trust-not-conductor", "no active conductor claim elects this instance in its clone");
  if (hasCloserConductor(input.root, fresh, dirname(binding.targetReal), binding.targetReal, input.instance, { gitCommonDir: binding.gitCommonDir, now, ...epoch })) return fail("trust-not-conductor", "another conductor holds this main root under a different workspace id");
  const nativePty = presence.launchContext?.nativePty;
  const incarnation: ConductorIncarnation = { instance: presence.instance, sessionId: presence.sessionId, bootId: presence.bootId, pid: presence.pid, startTime: presence.startTime, nativePtySession: nativePty?.session, cliPid: nativePty?.cliPid };
  return { ok: true, incarnation, binding, presence };
}
