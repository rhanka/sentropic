// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CaptureTool, RemoteCaptureContext, RemoteCaptureResult } from "./launch-context.js";
import { captureVersions } from "./launch-context.js";
import { atomicJson, launchKey, prepareAssets, privateDirectory, sha256 } from "./launch-install.js";
import { bootId, processStamp, spawnCapture } from "./launch-process.js";
import { register, registrationPath, retire, type LaunchRegistration } from "./launch-registration.js";
import { startSupervisor } from "./launch-supervisor.js";

const defaultAssets = fileURLToPath(new URL("../../../../../../assets/remote-capture", import.meta.url));

export async function launchRemoteCapture(context: RemoteCaptureContext,
  argv: readonly string[]): Promise<RemoteCaptureResult> {
  const [name, separator, ...args] = argv;
  if (!name || !Object.hasOwn(captureVersions, name) || (argv.length > 1 && separator !== "--")) {
    throw new Error("Usage: remote launch <gemini|agy|muse|opencode> [-- <native args>]");
  }
  const tool = name as CaptureTool;
  const unavailable = { status: "unavailable", tool } as const;
  const activation = await context.activation?.(tool);
  if (!activation || activation.executable.version !== captureVersions[tool] ||
      (tool === "opencode" && !activation.get) || typeof context.peerCredentials !== "function" ||
      typeof context.withLock !== "function" || typeof context.authorizeReader !== "function") return unavailable;
  const { executable } = activation;
  if (!isAbsolute(context.cwd) || await realpath(context.cwd) !== context.cwd ||
      !isAbsolute(executable.path) || await realpath(executable.path) !== executable.path ||
      !isAbsolute(activation.node) || context.target.pid !== context.root.pid || context.target.sid !== context.root.sid ||
      context.target.cliHost !== tool || !/^[a-f0-9]{64}$/.test(executable.digest)) return unavailable;
  const executableStat = await lstat(executable.path);
  if (!executableStat.isFile() || sha256(await readFile(executable.path)) !== executable.digest) return unavailable;
  await privateDirectory(context.directory);
  const directory = registrationPath(context.directory, context.target);
  if (Buffer.byteLength(join(directory, "w")) >= 104) return unavailable;
  const key = launchKey(context.target);
  const assets = await prepareAssets(context.assets ?? defaultAssets, join(directory, "assets"), tool, activation);
  const stamp = await processStamp(process.pid);
  if (!stamp || stamp.uid !== context.root.uid) return unavailable;
  const receipt: LaunchRegistration = {
    target: context.target, owner: { pid: process.pid, uid: stamp.uid, start: stamp.start, bootId: await bootId() },
    generation: randomUUID(), tool, complete: false, executable, assetDigest: activation.assetDigest,
    activeLaunches: 1, activation: "child-overlay", hashes: assets.hashes,
  };
  let reserved = false;
  const cleanup = () => context.withLock(key, async () => {
    if (reserved) { await retire(directory, receipt); reserved = false; }
  });

  let supervisor: Awaited<ReturnType<typeof startSupervisor>> | undefined;
  let exited: Extract<RemoteCaptureResult, { status: "exited" }> | undefined;
  try {
    await context.withLock(key, async () => {
      await register(directory, receipt);
      reserved = true;
      await assets.stage();
    });
    const overlay = await activation.overlay({ directory: join(directory, "assets"), entry: assets.entry,
      hookConfig: assets.hookConfig });
    const env = { ...(context.env ?? process.env) };
    delete env.SENTROPIC_CAPTURE_SOCKET;
    delete env.SENTROPIC_CAPTURE_GENERATION;
    for (const [key, value] of Object.entries(overlay.env ?? {})) {
      if (Object.hasOwn(env, key) || /^(?:HOME$|PATH$|SENTROPIC_CAPTURE_)/i.test(key)) return unavailable;
      env[key] = value;
    }
    const current = await lstat(executable.path);
    if (current.ino !== executableStat.ino || current.dev !== executableStat.dev ||
        current.ctimeMs !== executableStat.ctimeMs || current.size !== executableStat.size) return unavailable;
    supervisor = await startSupervisor(context, directory, receipt, activation, executableStat, assets.entry, cleanup);
    await context.withLock(key, () => atomicJson(join(directory, "receipt"), { ...receipt, complete: true }));
    env.SENTROPIC_CAPTURE_SOCKET = join(directory, "w");
    env.SENTROPIC_CAPTURE_GENERATION = receipt.generation;
    const child = (context.spawn ?? spawnCapture)(executable.path, [...overlay.prefix ?? [], ...args], {
      cwd: context.cwd, stdio: "inherit", env, shell: false,
    });
    const finished = child.done.then(exit => ({ status: "exited", tool, ...exit } as const), () => unavailable);
    if (child.pid !== undefined) {
      await supervisor.attach(child.pid).catch(async () => { await supervisor?.close().catch(() => {}); });
    }
    const result = await finished;
    if (result.status === "exited") exited = result;
    return result;
  } finally {
    try {
      if (supervisor) await supervisor.close();
      else await cleanup();
    } catch (error) {
      if (!exited) throw error;
      exited.cleanupError = error instanceof Error && error.message === "Capture overlay drift"
        ? error.message : "Capture cleanup failed";
    }
  }
}
