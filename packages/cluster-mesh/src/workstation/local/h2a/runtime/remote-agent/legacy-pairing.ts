import { readFileSync, readdirSync } from "node:fs";
import { privateJson, type RemoteEnvironment } from "../../../remote-setting.js";
import { classifyLiveness, me, parseLockRec } from "../local-files/succession-lock.js";
import { isRunnerAuthorityCurrent, readRunnerAuthority, resolveRunnerAuthorityPath } from "./runner-authority-store.js";
import { remoteRunnerRecordPath } from "./runner-control.js";
import { resolveRunnerLockPath } from "./runner-lock.js";
import type { StoredShareOptInEntry } from "./share-allowlist.js";
import { REMOTE_UP_ENROLMENT_ENV, type RemoteUpEnrolment } from "./up-runner.js";

/**
 * Pre-scope up cleared the allowlist before opening serving.json. A single
 * ceremony file alone cannot identify that up: its connection came from the
 * worker's launch environment. Check just that worker, never the caller's
 * shell, and retain no process details.
 */
export function legacyGrantsBelongTo(
  options: { root: string; configDir: string; env: RemoteEnvironment },
  binding: RemoteUpEnrolment, enrolledAt: unknown, servingSince: unknown,
  grants: readonly StoredShareOptInEntry[],
): boolean {
  try {
    const { root, configDir } = options;
    const files = readdirSync(configDir).filter(name => /^enrolment-record(?:\..+)?\.json$/.test(name));
    if (files.length !== 1 || typeof enrolledAt !== "string" || typeof servingSince !== "string") return false;
    const start = Date.parse(servingSince);
    const lockPath = resolveRunnerLockPath(options);
    const lock = privateJson(lockPath);
    const owner = parseLockRec(lock.provenance);
    const runner = privateJson(remoteRunnerRecordPath(options));
    if (owner.token !== lock.token || owner.pid !== lock.pid || runner.pid !== lock.pid ||
        typeof lock.startedAt !== "string" || !(Date.parse(enrolledAt) <= Date.parse(lock.startedAt) &&
          Date.parse(lock.startedAt) <= start) || !grants.every(grant => Date.parse(grant.optedInAt) >= start)) return false;

    const current = () => {
      const live = classifyLiveness(owner, me(), { protocol: "identity" });
      if (live.verdict !== "live" || !live.datable) return false;
      privateJson(resolveRunnerAuthorityPath(options));
      const authority = readRunnerAuthority(options);
      return authority.state === "valid" && authority.record.runnerIncarnation === owner.token &&
        isRunnerAuthorityCurrent(authority.record, options).valid && privateJson(lockPath).token === owner.token;
    };
    if (!current()) return false;
    const proc = `/proc/${owner.pid}`;
    const args = readFileSync(proc + "/cmdline", "utf8").split("\0");
    const expected = ["remote", "__runner-worker", "--root", root, "--config-dir", configDir, ""];
    if (args.length !== expected.length + 2 || !expected.every((value, i) => args[i + 2] === value)) return false;
    const entries = readFileSync(proc + "/environ", "utf8").split("\0");
    const matches = (name: string, value: string) => {
      const found = entries.filter(item => item.startsWith(name + "="));
      return found.length === 1 && found[0] === name + "=" + value;
    };
    return matches("H2A_REMOTE_RUNNER_WORKER", "1") &&
      Object.entries(REMOTE_UP_ENROLMENT_ENV).every(([key, name]) => matches(name, binding[key as keyof RemoteUpEnrolment])) &&
      current();
  } catch { return false; }
}
