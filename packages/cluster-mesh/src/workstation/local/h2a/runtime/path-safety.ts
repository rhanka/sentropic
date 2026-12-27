import { realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { canonicalWorkPath, isSystemTempPath } from "./scoped-temp.mjs";

export function trustedDirectory(candidate: string): string | undefined {
  const uid = process.geteuid?.();
  if (uid === undefined) return;
  try {
    const resolved = realpathSync(candidate);
    for (let dir = resolved; ; dir = dirname(dir)) {
      const info = statSync(dir);
      if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) || (info.mode & 0o022) !== 0) return;
      if (dir === dirname(dir)) return resolved;
    }
  } catch { /* Missing or inaccessible directory. */ }
}

export function completeDaemonPath(env: NodeJS.ProcessEnv, installedBin?: string): string {
  const path = env.PATH ?? "/usr/bin:/bin";
  let home = env.HOME;
  if (!home || !isAbsolute(home)) {
    try { home = userInfo().homedir; }
    catch { home = undefined; }
  }
  const bins = home && isAbsolute(home) && !home.includes(delimiter)
    ? [join(home, ".local", "bin"), join(home, ".npm-global", "bin")]
    : [];
  if (installedBin) bins.push(installedBin);
  const entries = path.split(delimiter);
  for (const bin of bins) {
    const resolved = trustedDirectory(bin);
    if (resolved && !resolved.includes(delimiter) && !entries.includes(resolved)) entries.push(resolved);
  }
  return entries.join(delimiter);
}

export function isOsTemporaryPath(candidate: string): boolean {
  return isSystemTempPath(candidate) || isSystemTempPath(canonicalWorkPath(candidate));
}
