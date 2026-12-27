// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CaptureActivation, CaptureTool, LaunchTarget } from "./launch-context.js";

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const launchKey = (target: Pick<LaunchTarget, "sid" | "generation" | "incarnation">) =>
  sha256(JSON.stringify([target.sid, target.generation, target.incarnation])).slice(0, 32);

export async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 ||
      await realpath(path) !== path) throw new Error("Capture runtime directory is not private");
}

export async function privateJson(path: string): Promise<unknown> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 128 * 1024 || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || await realpath(path) !== path) {
    throw new Error("Invalid capture registration");
  }
  return JSON.parse(await readFile(path, "utf8"));
}

export async function atomicJson(path: string, value: unknown) {
  const next = path + ".new";
  await writeFile(next, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await rename(next, path);
}

type Files = Map<string, Buffer>;
export async function matchesAsset(path: string, digest: string) {
  const stat = await lstat(path);
  return stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 &&
    (stat.mode & 0o777) === 0o600 && stat.size <= 1024 * 1024 &&
    await realpath(path) === path && sha256(await readFile(path)) === digest;
}

async function tree(path: string, directory = "", entries: Files = new Map()): Promise<Files> {
  if (await realpath(path) !== path) throw new Error("Capture asset link refused");
  for (const name of (await readdir(path)).sort()) {
    const file = join(path, name);
    const relative = join(directory, name);
    const stat = await lstat(file);
    if (stat.isDirectory()) await tree(file, relative, entries);
    else if (stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024 && entries.size < 100) {
      entries.set(relative, await readFile(file));
    } else throw new Error("Invalid capture asset");
  }
  return entries;
}

const checksums = (files: Files) => [...files].map(([name, bytes]) => [name, sha256(bytes)] as const);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const handlers = {
  gemini: "gemini/hooks/capture.mjs", agy: "agy/capture.mjs",
  muse: "muse/capture.mjs", opencode: "opencode/tui.mjs",
};
const configs = {
  gemini: "gemini/hooks/hooks.json", agy: "agy/hooks.json", muse: "muse/settings-fragment.json",
};

export async function prepareAssets(source: string, target: string, tool: CaptureTool, proof: CaptureActivation) {
  const files = await tree(source);
  if (sha256(JSON.stringify(checksums(files))) !== proof.assetDigest ||
      !files.has("common/send.mjs") || !files.has(handlers[tool])) throw new Error("Capture asset digest mismatch");
  const entry = join(target, handlers[tool]);
  const config = tool === "opencode" ? undefined : configs[tool];
  if (config) {
    const command = quote(proof.node) + " " + quote(entry);
    const content = files.get(config)?.toString();
    if (!content) throw new Error("Capture hook configuration missing");
    const replaced = content.replaceAll(/"command": "(?:@SENTROPIC_CAPTURE_COMMAND@|node \\"\$\{extensionPath\}\/hooks\/capture\.mjs\\")"/g,
      () => '"command": ' + JSON.stringify(command));
    if (content === replaced) throw new Error("Capture hook configuration did not match");
    files.set(config, Buffer.from(replaced));
  }
  const hashes = checksums(files);
  return {
    entry, hookConfig: config && join(target, config), hashes,
    async stage() {
      for (const [name, bytes] of files) {
        const path = join(target, name);
        await mkdir(dirname(path), { mode: 0o700, recursive: true });
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      }
      if (JSON.stringify(checksums(await tree(target))) !== JSON.stringify(hashes)) {
        throw new Error("Capture asset readback failed");
      }
    },
  };
}

export async function removeAssets(directory: string, hashes: readonly (readonly [string, string])[]) {
  const pending = new Set<string>();
  let drift = false;
  for (const [name, digest] of hashes) {
    if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(name) || name.split("/").some(part => part === "." || part === "..")) {
      throw new Error("Invalid capture receipt path");
    }
    const path = join(directory, name);
    for (let dir = dirname(path); dir.startsWith(directory + "/"); dir = dirname(dir)) pending.add(dir);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || await realpath(path) !== path ||
          stat.size > 1024 * 1024 || sha256(await readFile(path)) !== digest) drift = true;
      else await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const dir of [...pending, directory].sort((a, b) => b.length - a.length)) {
    try {
      if (await realpath(dir) !== dir) drift = true;
      else await rmdir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "ENOTDIR") drift = true;
      else if (code !== "ENOENT") throw error;
    }
  }
  if (drift) throw new Error("Capture overlay drift");
}
