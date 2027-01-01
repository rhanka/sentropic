import { readdirSync } from "node:fs";
import { DEFAULT_ENROLMENT_SECURITY_CONFIG } from "../../../../../node-enrolment/config.js";
import { parseRefreshChallengeRequest } from "../../../../../node-enrolment/wire.js";
import { listedRemoteOrigin } from "../../../../../remote/tiers.js";
import { saveEnrolmentRecord } from "../../../../enrolment-client/enrolment-record.js";
import { findRenewal } from "../../../../enrolment-client/renewal.js";
import { privateJson } from "../../../remote-setting.js";
import type { ManualAgent } from "./legacy-pairing.js";
import { loadNodeKey } from "./node-key.js";

function refuse(code: string, advice: string): never {
  throw new Error(`h2a remote autostart: ${code}. Nothing was changed. ${advice}`);
}

/** Five minutes more: the clocks of the site and of this workstation may differ a little. */
function endsWithin(end: string, days: number): boolean {
  const left = Date.parse(end) - Date.now();
  return left > 0 && left <= days * 86_400_000 + 5 * 60_000;
}

/**
 * Write the record of a pairing that has none, from what is already proven here. No new pairing.
 * - site, tenant and enrolment: the launch settings of the running agent, for a listed site only;
 * - node and fingerprint: the key of this workstation;
 * - ends and client version: the last renewal of that same pairing and key;
 * - enrolledAt: the start of the agent, which was paired by then.
 * Returns the name of the site, which is the name of its mesh.
 */
export function recordRunningPairing(configDir: string, agent: ManualAgent | undefined): string {
  if (readdirSync(configDir).some(name => /^enrolment-record(?:\..+)?\.json$/.test(name))) {
    refuse("remote-pairing-ambiguous", "A saved pairing exists. Choose it with --site <name>.");
  }
  if (!agent) {
    refuse("remote-agent-required", "No running agent shows the pairing. Start it with h2a remote up --confirm up, " +
      "or pair this workstation again with the command shown by the site.");
  }
  const key = loadNodeKey({ configDir });
  if (key.state !== "present") refuse("remote-key-changed", "The key of this workstation cannot be read.");
  const binding = parseRefreshChallengeRequest({ ...agent.binding, nodeId: key.nodeId });
  const publicOrigin = binding && listedRemoteOrigin(binding);
  if (!binding || !publicOrigin) refuse("remote-site-unknown", "The running agent does not use a known Remote site.");
  const renewal = findRenewal(configDir, binding, key.privateKeyPem);
  if (!renewal) refuse("remote-renewal-missing", "The running agent has not renewed this pairing yet. Try again later.");
  privateJson(renewal.path);
  const { hardExpiresAt, refreshExpiresAt } = renewal.lease;
  const { maxEnrolmentAgeDays, refreshWindowDays } = DEFAULT_ENROLMENT_SECURITY_CONFIG;
  if (!endsWithin(hardExpiresAt, maxEnrolmentAgeDays) || !endsWithin(refreshExpiresAt, refreshWindowDays)) {
    refuse("remote-renewal-invalid", "An end of the last renewal is past or too far. Check the clock, then try after the next renewal.");
  }
  if (!agent.current()) refuse("remote-agent-required", "The running agent ended meanwhile.");
  const { meshId, tenantId, enrolmentRef, nodeId } = binding;
  saveEnrolmentRecord(configDir, {
    version: 1, clusterId: meshId, meshId, tenantId, enrolmentRef, nodeId, publicOrigin, hardExpiresAt, refreshExpiresAt,
    fingerprint: key.fingerprint, enrolledAt: agent.startedAt, ...(renewal.accepted && { clientVersion: renewal.accepted }),
  });
  return meshId;
}
