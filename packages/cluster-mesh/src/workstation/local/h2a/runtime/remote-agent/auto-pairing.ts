import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseRefreshChallengeRequest } from "../../../../../node-enrolment/wire.js";
import { listedRemoteOrigin } from "../../../../../remote/tiers.js";
import { resolveEnrolmentRecordPath } from "../../../../enrolment-client/enrolment-record.js";
import { resolveShareServingStatePath } from "../../../../consent/stop-state.js";
import { assertPrivateDirectory } from "../../../paths.js";
import { automaticStopReason, privateJson, readRemoteSetting, userId, type RemoteEnvironment, type RemoteSetting } from "../../../remote-setting.js";
import { readActiveRemoteEnrolment } from "../../../remote-enrolment.js";
import { LocalRefusal } from "../../../server.js";
import { readExclusions, resolveExclusionsFilePath } from "./exclusions.js";
import { isKeyId, KEYRING_DIR, KEYRING_NODE_FILE, NODE_KEY_DIR } from "./keyring.js";
import { loadNodeKey } from "./node-key.js";
import { legacyGrantsBelongTo } from "./legacy-pairing.js";
import { runnerMayBeRunning } from "./runner-control.js";
import { readShareAllowlist, resolveShareAllowlistFilePath } from "./share-allowlist.js";
import { pairingScope, REMOTE_UP_ENROLMENT_ENV, validateRemoteUpEndpoints } from "./up-runner.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Selection = Pick<RemoteSetting, "root" | "configDir" | "clusterId" | "legacyServing"> & { readonly pairing?: string };

/** Resolve only the chosen ceremony. A different default, key rotation or new pairing needs a new choice. */
export function automaticPairing(selection: Selection, environment: RemoteEnvironment, afterDown = false) {
  const { root, clusterId, configDir } = selection;
  const uid = userId();
  if (!clusterId.trim() || automaticStopReason(root, environment, afterDown)) throw new LocalRefusal("remote-stopped");
  const store = lstatSync(root);
  if (!store.isDirectory() || store.uid !== uid || (store.mode & 0o022) || realpathSync(root) !== root) {
    throw new LocalRefusal("remote-root-unsafe");
  }
  for (const base of [root, configDir]) {
    const dir = join(base, "remote-control");
    if (lstatSync(dir, { throwIfNoEntry: false })) assertPrivateDirectory(dir, uid);
  }
  const active = readActiveRemoteEnrolment(configDir);
  const record = active ?? privateJson(resolveEnrolmentRecordPath(configDir, clusterId));
  const { publicOrigin, hardExpiresAt, meshId, tenantId, enrolmentRef, nodeId, fingerprint } = record;
  if (record.version !== 1 || record.clusterId !== clusterId || typeof publicOrigin !== "string" ||
      !publicOrigin.startsWith("https://") || new URL(publicOrigin).origin !== publicOrigin ||
      typeof hardExpiresAt !== "string" || !Number.isFinite(Date.parse(hardExpiresAt)) ||
      typeof enrolmentRef !== "string" || enrolmentRef.trim() !== enrolmentRef || !enrolmentRef) {
    throw new LocalRefusal("remote-pairing-invalid");
  }
  const endpoint = publicOrigin.replace(/^https:/, "wss:") + "/trunk/v1";
  const binding = parseRefreshChallengeRequest({ meshId, tenantId, endpoint, enrolmentRef, nodeId });
  if (!binding || !validateRemoteUpEndpoints(binding).ok) throw new LocalRefusal("remote-pairing-invalid");
  if (!active && !listedRemoteOrigin(binding)) throw new LocalRefusal("remote-site-unknown");
  const ring = join(configDir, NODE_KEY_DIR, KEYRING_DIR);
  const { defaultKeyId } = privateJson(join(ring, KEYRING_NODE_FILE));
  if (!isKeyId(defaultKeyId) || fingerprint !== defaultKeyId) throw new LocalRefusal("remote-key-changed");
  privateJson(join(ring, defaultKeyId + ".json"));
  const key = loadNodeKey({ configDir });
  if (key.state !== "present" || key.nodeId !== nodeId || key.fingerprint !== fingerprint) {
    throw new LocalRefusal("remote-key-changed");
  }
  const scope = pairingScope(binding);
  const serving = resolveShareServingStatePath(root);
  const marker = lstatSync(serving, { bigint: true, throwIfNoEntry: false });
  const previous = marker ? privateJson(serving) : null;
  for (const file of [resolveShareAllowlistFilePath({ configDir }), resolveExclusionsFilePath({ configDir })]) {
    if (lstatSync(file, { throwIfNoEntry: false })) privateJson(file, 1024 * 1024);
  }
  if (!readExclusions({ configDir }).ok) throw new LocalRefusal("remote-exclusions-unavailable");
  const grants = readShareAllowlist({ configDir });
  const pairing = digest([clusterId, scope, fingerprint, hardExpiresAt]);
  if (selection.pairing && selection.pairing !== pairing) throw new LocalRefusal("remote-pairing-changed");
  if (!grants.ok || (previous?.pairing !== undefined && previous.pairing !== scope)) {
    throw new LocalRefusal("remote-share-scope-unknown");
  }
  let legacyServing: string | undefined;
  if (marker && previous && previous.pairing === undefined) {
    // A later unscoped up cannot inherit an earlier migration.
    const stamp = digest([pairing, previous.updatedAt, String(marker.dev), String(marker.ino), String(marker.ctimeNs)]);
    const address = { root, configDir, env: environment };
    const vacant = !grants.file.entries.length && !runnerMayBeRunning(address);
    if (selection.legacyServing === stamp || (!selection.pairing && (vacant ||
        legacyGrantsBelongTo(address, binding, record.enrolledAt, previous.updatedAt, grants.file.entries)))) {
      legacyServing = stamp;
    } else if (grants.file.entries.length) throw new LocalRefusal("remote-share-scope-unknown");
  } else if (!previous && grants.file.entries.length && (!selection.pairing || selection.legacyServing)) {
    throw new LocalRefusal("remote-share-scope-unknown");
  }
  const latest = lstatSync(serving, { bigint: true, throwIfNoEntry: false });
  if (marker?.ino !== latest?.ino || marker?.dev !== latest?.dev || marker?.ctimeNs !== latest?.ctimeNs ||
      automaticStopReason(root, environment, afterDown)) throw new LocalRefusal("remote-stopped");
  const env: Record<string, string | undefined> = { ...environment, H2A_ROOT: root };
  for (const [field, name] of Object.entries(REMOTE_UP_ENROLMENT_ENV)) {
    env[name] = binding[field as keyof typeof REMOTE_UP_ENROLMENT_ENV];
  }
  return { env, binding, hardEnd: Date.parse(hardExpiresAt), pairing, legacyServing };
}

/** Synchronous admission guard, also used after asynchronous inventory reads. */
export function stillSelected(selection: RemoteSetting, env: RemoteEnvironment): boolean {
  try {
    const current = readRemoteSetting(env);
    return current?.id === selection.id && current.pairing === selection.pairing && current.legacyServing === selection.legacyServing &&
      current.root === selection.root &&
      current.configDir === selection.configDir && current.clusterId === selection.clusterId && !automaticStopReason(selection.root, env);
  } catch { return false; }
}
