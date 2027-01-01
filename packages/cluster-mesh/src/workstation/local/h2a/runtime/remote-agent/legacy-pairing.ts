import { readFileSync, readdirSync } from "node:fs";
import { privateJson, type RemoteEnvironment } from "../../../remote-setting.js";
import { classifyLiveness, me, parseLockRec } from "../local-files/succession-lock.js";
import { isRunnerAuthorityCurrent, readRunnerAuthority, resolveRunnerAuthorityPath } from "./runner-authority-store.js";
import { remoteRunnerRecordPath } from "./runner-control.js";
import { resolveRunnerLockPath } from "./runner-lock.js";
import type { StoredShareOptInEntry } from "./share-allowlist.js";
import { REMOTE_UP_ENROLMENT_ENV, type RemoteUpEnrolment } from "./up-runner.js";

/** The worker `up` started for an address, and the connection it was launched with. */
export interface ManualAgent {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
  readonly binding: Omit<RemoteUpEnrolment, "nodeId">;
  /** Does the same process still hold the slot? */
  current(): boolean;
}

/**
 * Read the process that holds the slot, never the caller's shell. The lock and the address must
 * name one live process, whose launch line and settings are those of a worker started by hand for
 * this address. Retain no other process detail.
 */
export function readManualAgent(options: { root: string; configDir: string; env: RemoteEnvironment }): ManualAgent | undefined {
  try {
    const { root, configDir } = options;
    const lockPath = resolveRunnerLockPath(options);
    const lock = privateJson(lockPath);
    const owner = parseLockRec(lock.provenance);
    const { pid, token } = owner;
    if (token !== lock.token || pid !== lock.pid || privateJson(remoteRunnerRecordPath(options)).pid !== pid ||
        typeof lock.startedAt !== "string" || !Number.isFinite(Date.parse(lock.startedAt))) return;
    const current = () => {
      try {
        const live = classifyLiveness(owner, me(), { protocol: "identity" });
        return live.verdict === "live" && live.datable && privateJson(lockPath).token === token;
      } catch { return false; }
    };
    if (!current()) return;
    const proc = `/proc/${pid}`;
    const args = readFileSync(proc + "/cmdline", "utf8").split("\0");
    const expected = ["remote", "__runner-worker", "--root", root, "--config-dir", configDir, ""];
    if (args.length !== expected.length + 2 || !expected.every((value, i) => args[i + 2] === value)) return;
    const entries = readFileSync(proc + "/environ", "utf8").split("\0");
    const setting = (name: string) => {
      const found = entries.filter(item => item.startsWith(name + "="));
      if (found.length !== 1) throw new Error("remote-agent-unproven");
      return found[0].slice(name.length + 1);
    };
    const { meshId, tenantId, endpoint, enrolmentRef } = REMOTE_UP_ENROLMENT_ENV;
    const binding = { meshId: setting(meshId), tenantId: setting(tenantId), endpoint: setting(endpoint), enrolmentRef: setting(enrolmentRef) };
    if (setting("H2A_REMOTE_RUNNER_WORKER") !== "1" || !current()) return;
    return { pid, token, startedAt: lock.startedAt, binding, current };
  } catch { return undefined; }
}

/**
 * Pre-scope up cleared the allowlist before opening serving.json. A single
 * ceremony file alone cannot identify that up: its connection came from the
 * worker's launch environment.
 */
export function legacyGrantsBelongTo(
  options: { root: string; configDir: string; env: RemoteEnvironment },
  binding: RemoteUpEnrolment, enrolledAt: unknown, servingSince: unknown,
  grants: readonly StoredShareOptInEntry[],
): boolean {
  try {
    const files = readdirSync(options.configDir).filter(name => /^enrolment-record(?:\..+)?\.json$/.test(name));
    const agent = readManualAgent(options);
    if (!agent || files.length !== 1 || typeof enrolledAt !== "string" || typeof servingSince !== "string") return false;
    const start = Date.parse(servingSince);
    const launched = Date.parse(agent.startedAt);
    if (!(Date.parse(enrolledAt) <= launched && launched <= start) ||
        !grants.every(grant => Date.parse(grant.optedInAt) >= start) ||
        !Object.entries(agent.binding).every(([key, value]) => binding[key as keyof RemoteUpEnrolment] === value)) return false;
    privateJson(resolveRunnerAuthorityPath(options));
    const authority = readRunnerAuthority(options);
    return authority.state === "valid" && authority.record.runnerIncarnation === agent.token &&
      isRunnerAuthorityCurrent(authority.record, options).valid && agent.current();
  } catch { return false; }
}
