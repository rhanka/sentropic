// SPDX-License-Identifier: Apache-2.0

import { lstat, mkdir, realpath, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { LaunchTarget, CaptureActivation, CaptureTool } from "./launch-context.js";
import { atomicJson, launchKey, privateDirectory, privateJson, removeAssets } from "./launch-install.js";
import { bootId, processStamp } from "./launch-process.js";

export interface LaunchRegistration {
  target: LaunchTarget;
  owner: { pid: number; uid: number; start: string; bootId: string };
  generation: string;
  tool: CaptureTool;
  complete: boolean;
  executable: CaptureActivation["executable"];
  assetDigest: string;
  activeLaunches: number;
  activation: "child-overlay";
  hashes: readonly (readonly [string, string])[];
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export const registrationPath = (directory: string, target: LaunchTarget) => join(directory, launchKey(target));

export function sameTarget(a: LaunchTarget, b: LaunchTarget) {
  return a.sid === b.sid && a.generation === b.generation && a.incarnation === b.incarnation &&
    a.nativeId === b.nativeId && a.cliHost === b.cliHost && a.socketPath === b.socketPath &&
    a.pid === b.pid && a.startedAt === b.startedAt;
}

export async function readRegistration(directory: string): Promise<LaunchRegistration | null> {
  try {
    await privateDirectory(directory);
    return await privateJson(join(directory, "receipt")) as LaunchRegistration;
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

export async function ownerAlive(registration: LaunchRegistration) {
  const owner = registration.owner;
  if (!owner || owner.uid !== process.getuid?.() || !/^\d+$/.test(owner.start) ||
      !Number.isSafeInteger(owner.pid) || owner.pid <= 1) throw new Error("Invalid capture owner");
  if (owner.bootId !== await bootId()) return false;
  const stamp = await processStamp(owner.pid);
  if (!stamp) {
    const directory = await lstat(`/proc/${owner.pid}`).catch(error => { if (!absent(error)) throw error; });
    if (directory) throw new Error("Capture owner liveness unavailable");
    return false;
  }
  return stamp.uid === owner.uid && stamp.start === owner.start && stamp.state !== "Z";
}

export async function register(directory: string, receipt: LaunchRegistration) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const prior = await readRegistration(directory);
    if (prior) {
      if (await ownerAlive(prior)) throw new Error("Capture launch already active");
      await retire(directory, prior);
    } else {
      await privateDirectory(directory);
      await removePending(directory);
      await rmdir(directory);
    }
    await mkdir(directory, { mode: 0o700 });
  }
  await atomicJson(join(directory, "receipt"), receipt);
}

async function removePending(directory: string) {
  const path = join(directory, "receipt.new");
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 ||
        stat.nlink !== 1 || await realpath(path) !== path) throw new Error("Capture receipt drift");
    await unlink(path);
  } catch (error) { if (!absent(error)) throw error; }
}

export async function retire(directory: string, receipt: LaunchRegistration) {
  for (const name of ["w", "r"]) {
    const path = join(directory, name);
    try {
      const stat = await lstat(path);
      if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("Capture socket drift");
      await unlink(path);
    } catch (error) { if (!absent(error)) throw error; }
  }
  await removePending(directory);
  await removeAssets(join(directory, "assets"), receipt.hashes);
  await unlink(join(directory, "receipt"));
  await rmdir(directory);
}
